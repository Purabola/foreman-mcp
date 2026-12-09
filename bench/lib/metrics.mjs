// Pure metric computation for one benchmark run: raw logs in, metrics.json out.
//
// collect.mjs reads the files; everything here takes strings and plain objects
// so the tests can feed hand-built input. The token and speed rules are the
// dashboard's: parseClaude() for the Opus orchestrator and parseOpencode() for
// the OpenCode builders (which follows src/core.js `events()`), so the bench
// numbers mean the same thing as the numbers in the web UI.
import { windowReset } from "./limits.mjs";
import { parseClaude, speedOf as claudeSpeedOf } from "../../web/server/parse/claude.ts";
import { parseOpencode, speedOf as opencodeSpeedOf } from "../../web/server/parse/opencode.ts";

// The two models the price table must cover. run.json names the Claude model,
// but the builder model is fixed by foreman's spawn config (src/core.js MODEL)
// and is the same in every F run, so a constant is enough.
export const CLAUDE_PRICE_MODEL = "claude-opus-5-5";
export const BUILDER_PRICE_MODEL = "deepseek-v4.1-flash";

// A run may not run more than this many builders at once (docs/benchmark.md).
const MAX_CONCURRENCY = 3;

// The modelUsage cross-check counts as a match when the two token totals are
// within this relative difference.
const MODEL_USAGE_TOLERANCE = 0.02;

// Our priced Claude cost and the CLI's own total_cost_usd should agree to
// within this relative difference before a run is flagged.
const COST_TOLERANCE = 0.03;

function isRec(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v) {
  return typeof v === "string" ? v : "";
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function toMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// cacheWrite is the total of both cache tiers; cacheWrite5m and cacheWrite1h
// split it when the usage says how (Claude 2.1.330 writes 1-hour entries), so
// cost can use the $5 / $8 per MTok rates.
const zeroTokens = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 });

function addTokens(into, add) {
  into.input += add.input || 0;
  into.output += add.output || 0;
  into.reasoning += add.reasoning || 0;
  into.cacheRead += add.cacheRead || 0;
  into.cacheWrite += add.cacheWrite || 0;
  into.cacheWrite5m += add.cacheWrite5m || 0;
  into.cacheWrite1h += add.cacheWrite1h || 0;
  return into;
}

// The four billed fields, in the order metrics.json uses them.
function billedTokens(t) {
  return { input: t.input || 0, output: t.output || 0, cacheRead: t.cacheRead || 0, cacheWrite: t.cacheWrite || 0 };
}

function tokensTotal(t) {
  return (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);
}

// Field-wise difference, never negative: modelUsage is the API's own count and
// can be a token or two below the stream's for reasons we do not control.
function minusTokens(a, b) {
  const sub = (x, y) => Math.max(0, (x || 0) - (y || 0));
  return {
    input: sub(a.input, b.input),
    output: sub(a.output, b.output),
    cacheRead: sub(a.cacheRead, b.cacheRead),
    cacheWrite: sub(a.cacheWrite, b.cacheWrite),
  };
}

function jsonLines(raw) {
  const out = [];
  for (const line of str(raw).split("\n")) {
    const text = line.trim();
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue; // a CLI warning or a half-written line, not an event
    }
    if (isRec(parsed)) out.push(parsed);
  }
  return out;
}

// ── the orchestrator stream ──

// Generation speed needs the time of each message's first streamed delta
// (parseClaude reads `tFirst`). The dashboard's manager stamps it live; a
// recorded run only has the `t` of every line, so rebuild it from the
// message_start / first content_block_delta lines that run.mjs keeps.
export function withFirstDeltaTimes(raw) {
  const lines = str(raw).split("\n");
  const firstDelta = new Map(); // message id -> t of its first content delta
  let current = null;
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isRec(parsed) || parsed.type !== "stream_event" || !isRec(parsed.event)) continue;
    const event = parsed.event;
    if (event.type === "message_start") {
      const message = isRec(event.message) ? event.message : null;
      current = message ? str(message.id) || null : null;
      continue;
    }
    if (event.type === "content_block_delta" && current && !firstDelta.has(current)) {
      const t = toMs(parsed.t);
      if (t !== null) firstDelta.set(current, t);
    }
  }
  if (firstDelta.size === 0) return str(raw);
  const out = [];
  for (const line of lines) {
    const text = line.trim();
    if (!text) {
      out.push(line);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      out.push(line);
      continue;
    }
    if (!isRec(parsed) || parsed.type !== "assistant" || toMs(parsed.tFirst) !== null) {
      out.push(line);
      continue;
    }
    const message = isRec(parsed.message) ? parsed.message : null;
    const id = message ? str(message.id) : "";
    const first = id ? firstDelta.get(id) : undefined;
    if (first === undefined) {
      out.push(line);
      continue;
    }
    out.push(JSON.stringify({ ...parsed, tFirst: first }));
  }
  return out.join("\n");
}

function resultTextOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (isRec(block) && block.type === "text") parts.push(str(block.text));
  }
  return parts.join("\n");
}

// Everything collect needs from the stream besides the token sums parseClaude
// already does: tool calls and their results, background notifications, rate
// limit events, retry events and the result lines.
export function scanStream(raw) {
  const out = {
    toolUses: [],                // { id, name, input, at }
    results: new Map(),          // tool_use id -> { at, isError, text }
    notifications: new Map(),    // tool_use id -> at of its task-notification
    rateLimits: [],              // { at, fiveHour, sevenDay } in percent
    resultLines: [],             // { at, modelUsage, costUsd, cacheWrite5m, cacheWrite1h }
    apiRetries: 0,
    assistantIds: new Set(),
    firstAt: null,
    lastAt: null,
    // Cache-write split of the whole stream: { five, one } in tokens.
    cacheWriteSplit: { five: 0, one: 0 },
  };
  // usage.cache_creation is repeated on every line of a message, so keep the
  // largest value per message id.
  const splitById = new Map();
  for (const parsed of jsonLines(raw)) {
    const at = toMs(parsed.t) ?? toMs(parsed.timestamp);
    if (at !== null) {
      if (out.firstAt === null || at < out.firstAt) out.firstAt = at;
      if (out.lastAt === null || at > out.lastAt) out.lastAt = at;
    }
    const type = str(parsed.type);

    if (type === "assistant") {
      const message = isRec(parsed.message) ? parsed.message : null;
      if (!message) continue;
      const id = str(message.id);
      if (id) out.assistantIds.add(id);
      const creation = isRec(message.usage) && isRec(message.usage.cache_creation) ? message.usage.cache_creation : null;
      if (id && creation) {
        const prev = splitById.get(id) ?? { five: 0, one: 0 };
        splitById.set(id, {
          five: Math.max(prev.five, num(creation.ephemeral_5m_input_tokens)),
          one: Math.max(prev.one, num(creation.ephemeral_1h_input_tokens)),
        });
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!isRec(block) || block.type !== "tool_use") continue;
        out.toolUses.push({
          id: str(block.id),
          name: str(block.name),
          input: isRec(block.input) ? block.input : {},
          at,
        });
      }
      continue;
    }

    if (type === "user") {
      const message = isRec(parsed.message) ? parsed.message : null;
      if (!message) continue;
      const content = message.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (!isRec(block) || block.type !== "tool_result") continue;
        const id = str(block.tool_use_id);
        if (!id) continue;
        if (at !== null) out.results.set(id, {
          at,
          isError: block.is_error === true,
          text: resultTextOf(block.content),
        });
      }
      // A background agent's end shows up as a task-notification user message,
      // which names the tool call that started it.
      const text = resultTextOf(content) || (typeof content === "string" ? content : "");
      if (text.includes("<task-notification>") && at !== null) {
        for (const match of text.matchAll(/<tool-use-id>([^<]+)<\/tool-use-id>/g)) {
          const id = match[1].trim();
          if (id) out.notifications.set(id, at);
        }
      }
      continue;
    }

    if (type === "rate_limit_event") {
      // utilization is a 0..1 fraction (web/shared/types.ts RateWindow), the
      // dashboard shows it as a percent (web/app/panes/usage/format.ts).
      const info = isRec(parsed.rate_limit_info) ? parsed.rate_limit_info : null;
      const windows = info && isRec(info.unifiedWindows) ? info.unifiedWindows : null;
      if (!windows || at === null) continue;
      const five = isRec(windows.five_hour) ? windows.five_hour : null;
      const seven = isRec(windows.seven_day) ? windows.seven_day : null;
      if (!five && !seven) continue;
      // Keep two decimals so a 0.55 fraction reads as 55, not 55.00000000001.
      const pct = (window) => (window ? Number((num(window.utilization) * 100).toFixed(2)) : null);
      out.rateLimits.push({ at, fiveHour: pct(five), sevenDay: pct(seven) });
      continue;
    }

    if (type === "result") {
      const usage = isRec(parsed.usage) ? parsed.usage : null;
      const creation = usage && isRec(usage.cache_creation) ? usage.cache_creation : null;
      out.resultLines.push({
        at,
        modelUsage: isRec(parsed.modelUsage) ? parsed.modelUsage : null,
        costUsd: typeof parsed.total_cost_usd === "number" && Number.isFinite(parsed.total_cost_usd) ? parsed.total_cost_usd : null,
        cacheWrite5m: creation ? num(creation.ephemeral_5m_input_tokens) : 0,
        cacheWrite1h: creation ? num(creation.ephemeral_1h_input_tokens) : 0,
      });
      continue;
    }

    // A retried API call. Claude Code reports it as a `system`/`api_retry`
    // event; older builds used a bare `api_retry` line.
    if (type === "api_retry" || (type === "system" && /retry/i.test(str(parsed.subtype)))) {
      out.apiRetries += 1;
    }
  }
  // A turn with no complete assistant line is counted from its result line, so
  // its split comes from there too.
  if (splitById.size === 0) {
    for (const result of out.resultLines) {
      out.cacheWriteSplit.five += result.cacheWrite5m;
      out.cacheWriteSplit.one += result.cacheWrite1h;
    }
  } else {
    for (const entry of splitById.values()) {
      out.cacheWriteSplit.five += entry.five;
      out.cacheWriteSplit.one += entry.one;
    }
  }
  return out;
}

// Put the stream's cache-write split on a token count, never letting the tiers
// exceed the total (a partial message can be counted in one place and not the
// other).
export function withWriteSplit(tokens, split) {
  const total = tokens.cacheWrite || 0;
  const five = Math.max(0, Math.min(split?.five || 0, total));
  const one = Math.max(0, Math.min(split?.one || 0, total - five));
  return { ...tokens, cacheWrite5m: five, cacheWrite1h: one };
}

// modelUsage: per model, { inputTokens, outputTokens, cacheReadInputTokens,
// cacheCreationInputTokens, ... } (recorded from a real result line).
function modelUsageTokens(modelUsage) {
  if (!isRec(modelUsage)) return null;
  const tokens = zeroTokens();
  let found = false;
  for (const entry of Object.values(modelUsage)) {
    if (!isRec(entry)) continue;
    found = true;
    tokens.input += num(entry.inputTokens);
    tokens.output += num(entry.outputTokens);
    tokens.cacheRead += num(entry.cacheReadInputTokens);
    tokens.cacheWrite += num(entry.cacheCreationInputTokens);
  }
  return found ? billedTokens(tokens) : null;
}

// ── builders ──

// C arm: the subagent transcripts. Claude Code writes one line per content
// block, so the same assistant message appears several times; count it once.
export function transcriptTokens(texts) {
  const seen = new Set();
  const tokens = zeroTokens();
  for (const text of texts) {
    for (const parsed of jsonLines(text)) {
      if (str(parsed.type) !== "assistant") continue;
      const message = isRec(parsed.message) ? parsed.message : null;
      if (!message) continue;
      const id = str(message.id) || str(parsed.uuid);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const usage = isRec(message.usage) ? message.usage : {};
      const creation = isRec(usage.cache_creation) ? usage.cache_creation : null;
      // Thinking tokens are a subset of output_tokens, so they are not put in
      // `reasoning`: the output rate already pays for them.
      addTokens(tokens, {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        reasoning: 0,
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
        cacheWrite5m: creation ? num(creation.ephemeral_5m_input_tokens) : 0,
        cacheWrite1h: creation ? num(creation.ephemeral_1h_input_tokens) : 0,
      });
    }
  }
  return { messages: seen.size, tokens };
}

// F arm: one events.jsonl per foreman build task. parseOpencode sums the
// step_finish tokens (the src/core.js rule) and gives the generation time, so
// the speed means what it means in the dashboard.
export function foremanTaskStats(task) {
  const parse = parseOpencode(str(task.eventsText), { task: str(task.id), project: "bench" });
  let firstAt = null;
  let lastAt = null;
  for (const parsed of jsonLines(task.eventsText)) {
    const at = toMs(parsed.timestamp);
    if (at === null) continue;
    if (firstAt === null || at < firstAt) firstAt = at;
    if (lastAt === null || at > lastAt) lastAt = at;
  }
  return {
    tokens: { ...billedTokens(parse.tokens), reasoning: parse.tokens.reasoning },
    genMs: parse.genMs,
    genOutput: parse.genOutput,
    firstAt,
    lastAt,
    questions: Array.isArray(task.questions) ? task.questions.length : 0,
    retries: num(task.retries),
  };
}

// Largest number of intervals that overlap at the same instant.
export function peakConcurrency(intervals) {
  const edges = [];
  for (const span of intervals) {
    if (span.start === null || span.end === null) continue;
    const start = Math.min(span.start, span.end);
    const end = Math.max(span.start, span.end);
    edges.push({ at: start, d: 1 });
    edges.push({ at: end, d: -1 });
  }
  // An end at the same millisecond as another start closes first: back-to-back
  // calls are not concurrent.
  edges.sort((a, b) => (a.at === b.at ? a.d - b.d : a.at - b.at));
  let live = 0;
  let peak = 0;
  for (const edge of edges) {
    live += edge.d;
    if (live > peak) peak = live;
  }
  return peak;
}

// ── smoke test timing ──

// Did this tool output report a passing test run? node:test prints
// "# pass N" / "# fail N"; Playwright prints "N passed" / "N failed".
export function testsPassed(text) {
  const body = str(text);
  const passed = /(^|\n)#\s*pass\s+([1-9]\d*)/.test(body) || /\b([1-9]\d*)\s+pass(?:ing|ed)\b/.test(body);
  if (!passed) return false;
  const failed = /(^|\n)#\s*fail\s+([1-9]\d*)/.test(body) || /\b([1-9]\d*)\s+fail(?:ing|ed)\b/.test(body);
  return !failed;
}

const TEST_COMMAND = /(^|[\s;&|])(npm\s+(run\s+)?test|npx\s+playwright\s+test|playwright\s+test)\b/;

// Times when a run first showed a passing test, in ms. The first of them is
// "time to the first passing smoke test"; it is approximate, because a run can
// pass a narrow test early and the harness smoke check has its own cadence.
export function smokePassTimes({ run, stream, foremanTasks = [] }) {
  const times = [];
  for (const check of Array.isArray(run.smokeChecks) ? run.smokeChecks : []) {
    if (!isRec(check) || check.passed !== true) continue;
    const at = toMs(check.at);
    if (at !== null) times.push(at);
  }
  const uses = new Map();
  for (const use of stream.toolUses) if (use.id) uses.set(use.id, use);
  for (const [id, result] of stream.results) {
    if (result.isError || !testsPassed(result.text)) continue;
    const use = uses.get(id);
    if (!use) continue;
    const name = use.name;
    const command = str(use.input.command);
    const isBashTest = /^bash$/i.test(name) && TEST_COMMAND.test(command);
    const isMerge = /^mcp__foreman__merge$/i.test(name);
    if ((isBashTest || isMerge) && result.at !== null) times.push(result.at);
  }
  // F arm: a builder running the project's tests in its own events file.
  for (const task of foremanTasks) {
    for (const parsed of jsonLines(task.eventsText)) {
      if (str(parsed.type) !== "tool_use") continue;
      const part = isRec(parsed.part) ? parsed.part : null;
      if (!part || !/^(bash|shell)$/i.test(str(part.tool))) continue;
      const state = isRec(part.state) ? part.state : null;
      const input = state && isRec(state.input) ? state.input : null;
      const command = input ? str(input.command) : "";
      if (!TEST_COMMAND.test(command)) continue;
      const output = state ? str(state.output) : "";
      if (!testsPassed(output)) continue;
      const at = toMs(parsed.timestamp);
      if (at !== null) times.push(at);
    }
  }
  return times.sort((a, b) => a - b);
}

// ── limits and prices ──

function pctOf(window) {
  if (!isRec(window)) return null;
  const pct = window.pct;
  return typeof pct === "number" && Number.isFinite(pct) ? pct : null;
}

// With `detectReset` a window that started over during the run has no delta
// (the readings belong to two windows) and carries `reset: true`.
function windowDelta(before, after, { detectReset = false } = {}) {
  const b = pctOf(before);
  const a = pctOf(after);
  if (detectReset && windowReset(before, after)) return { before: b, after: a, delta: null, reset: true };
  return { before: b, after: a, delta: b === null || a === null ? null : a - b };
}

// USD for one token count at one model's rates, per million tokens.
// `reasoningAsOutput` is true for the OpenCode builders, which bill reasoning
// tokens at the output rate; Claude's thinking tokens are already in output.
//
// Cache writes are priced per tier when both the table and the usage know the
// split (5-minute writes cost 1.25x input, 1-hour writes 2x). A write the
// usage does not classify is priced at the 1-hour rate, which is what Claude
// Code 2.1.330 actually buys.
export function costOf(tokens, rates, reasoningAsOutput = false) {
  if (!isRec(rates)) return null;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
    if (typeof rates[key] !== "number" || !Number.isFinite(rates[key])) return null;
  }
  const rate5m = typeof rates.cacheWrite5m === "number" ? rates.cacheWrite5m : rates.cacheWrite;
  const rate1h = typeof rates.cacheWrite1h === "number" ? rates.cacheWrite1h : rates.cacheWrite;
  const five = Math.max(0, tokens.cacheWrite5m || 0);
  const one = Math.max(0, tokens.cacheWrite1h || 0);
  const unclassified = Math.max(0, (tokens.cacheWrite || 0) - five - one);
  const output = (tokens.output || 0) + (reasoningAsOutput ? tokens.reasoning || 0 : 0);
  return (
    (tokens.input || 0) * rates.input +
    output * rates.output +
    (tokens.cacheRead || 0) * rates.cacheRead +
    five * rate5m +
    (one + unclassified) * rate1h
  ) / 1e6;
}

// Do two dollar figures agree within a relative tolerance?
function within(a, b, tolerance) {
  if (a === null || b === null) return null;
  if (a === 0 && b === 0) return true;
  return Math.abs(a - b) / Math.max(a, b) <= tolerance;
}

function withinTolerance(a, b) {
  const x = tokensTotal(a);
  const y = tokensTotal(b);
  if (x === 0 && y === 0) return true;
  return Math.abs(x - y) / Math.max(x, y) <= MODEL_USAGE_TOLERANCE;
}

// ── the whole run ──

// buildMetrics takes the already-read parts of one run:
//   run          raw/run.json
//   streamText   raw/stream.jsonl (or "")
//   limitsBefore raw/limits-before.json (or null)
//   limitsAfter  raw/limits-after.json (or null)
//   foremanTasks [{ id, meta, eventsText, questions: [file names], retries }]
//   transcripts  [{ file, text }]  subagent transcripts of a C run
//   prices       bench/prices.json (or null)
// The orchestrator's tokens from the kept stream events: each message's final
// usage is on its message_delta; a message the cap cut off has only its
// message_start. Subagent events (parent_tool_use_id set) are left out: C's
// subagents are counted from their transcripts.
export function streamEventTokens(streamText) {
  const out = zeroTokens();
  let open = null; // the usage of a started message with no delta yet
  const take = (usage) => {
    const creation = isRec(usage.cache_creation) ? usage.cache_creation : null;
    addTokens(out, {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
      cacheWrite5m: creation ? num(creation.ephemeral_5m_input_tokens) : 0,
      cacheWrite1h: creation ? num(creation.ephemeral_1h_input_tokens) : 0,
    });
  };
  for (const obj of jsonLines(streamText)) {
    if (!isRec(obj) || obj.type !== "stream_event" || obj.parent_tool_use_id) continue;
    const event = isRec(obj.event) ? obj.event : null;
    if (!event) continue;
    if (event.type === "message_start") {
      if (open) take(open);
      open = isRec(event.message) && isRec(event.message.usage) ? event.message.usage : null;
    } else if (event.type === "message_delta" && isRec(event.usage)) {
      // The delta repeats the input side and has the final output count; keep
      // the start's cache split, which the delta may not carry.
      take({ ...event.usage, cache_creation: event.usage.cache_creation ?? open?.cache_creation });
      open = null;
    }
  }
  if (open) take(open);
  return out;
}

export function buildMetrics({ run, streamText = "", limitsBefore = null, limitsAfter = null, foremanTasks = [], transcripts = [], prices = null }) {
  if (!isRec(run)) throw new Error("buildMetrics: run.json is not an object");
  const arm = run.arm === "C" ? "C" : "F";
  const isForeman = arm === "F";
  const stream = scanStream(streamText);
  const parse = parseClaude(withFirstDeltaTimes(streamText), {
    project: "bench",
    session: str(run.id) || "run",
    atFor: () => num(run.promptSentAt),
  });
  const now = toMs(run.endedAt) ?? toMs(run.finalResultAt) ?? stream.lastAt ?? 0;

  // Opus orchestrator. The token total comes from parseClaude; the cache-write
  // split (5m vs 1h) comes from the stream so the two rates can be priced.
  // A run the cap killed has no result line after its last turn, so the parse
  // misses that turn (all of it, when there was no result at all). The stream
  // events then hold more, and they win.
  // The 5m/1h split comes from the orchestrator's own message events when they
  // have one: the older stream split mixed in subagent lines and priced the
  // pilot's 1-hour writes at the 5-minute rate.
  const fromEvents = streamEventTokens(streamText);
  const useEvents = tokensTotal(fromEvents) > tokensTotal(parse.tokens);
  const base = billedTokens(useEvents ? fromEvents : parse.tokens);
  const eventSplit = fromEvents.cacheWrite5m + fromEvents.cacheWrite1h > 0
    ? { five: fromEvents.cacheWrite5m, one: fromEvents.cacheWrite1h }
    : stream.cacheWriteSplit;
  const opusTokens = withWriteSplit(base, eventSplit);
  const firstAssistant = parse.samples[0] ?? null;
  const firstCallCacheRead = firstAssistant ? firstAssistant.tokens.cacheRead : null;
  const opusSpeed = claudeSpeedOf(parse, now).avgTokPerSec;

  // Builders.
  let builderCount;
  let peak;
  let builderTokens = zeroTokens();
  let buildersTokPerSec = null;
  let builderQuestions = 0;
  let retries = 0;
  const crossCheck = { reportedByResult: null, fromTranscripts: null, match: null };
  let builderKind;

  if (isForeman) {
    builderKind = "deepseek";
    const stats = foremanTasks.map(foremanTaskStats);
    builderCount = foremanTasks.length;
    for (const stat of stats) {
      addTokens(builderTokens, stat.tokens);
      builderQuestions += stat.questions;
      retries += stat.retries;
    }
    peak = peakConcurrency(stats.map((stat) => ({ start: stat.firstAt, end: stat.lastAt })));
    // A copied task folder carries its question files. If the copy lost them,
    // the orchestrator stream still shows each answer it gave.
    if (builderQuestions === 0) {
      const ids = new Set(Array.isArray(run.foremanTaskIds) ? run.foremanTaskIds.map(String) : []);
      const seen = new Set();
      for (const use of stream.toolUses) {
        if (!/^mcp__foreman__answer$/i.test(use.name)) continue;
        if (use.id && seen.has(use.id)) continue;
        if (use.id) seen.add(use.id);
        const task = str(use.input.task_id) || str(use.input.task);
        if (ids.size && task && !ids.has(task)) continue;
        builderQuestions += 1;
      }
    }
    // One speed across all builders: their generation time and generated
    // tokens summed first, then the dashboard's speedOf formula.
    const genMs = stats.reduce((n, stat) => n + stat.genMs, 0);
    const genOutput = stats.reduce((n, stat) => n + stat.genOutput, 0);
    buildersTokPerSec = opencodeSpeedOf({ genMs, genOutput, outputSamples: [] }, 0).avgTokPerSec;
  } else {
    builderKind = "opus-subagent";
    const agentCalls = stream.toolUses.filter((use) => /^(agent|task)$/i.test(use.name));
    builderCount = agentCalls.length;
    const transcriptSums = transcriptTokens(transcripts.map((t) => str(t.text)));
    builderTokens = { ...zeroTokens(), ...transcriptSums.tokens };
    peak = peakConcurrency(agentCalls.map((use) => {
      const result = use.id ? stream.results.get(use.id) : null;
      // A background agent has no tool_result; the task-notification that
      // announces its completion names the call, so it ends there.
      const notified = use.id ? stream.notifications.get(use.id) : null;
      const ended = result?.at ?? notified ?? null;
      return { start: use.at, end: ended ?? now };
    }));
    // The transcript only records when each message finished, and the gaps
    // between messages include the subagent's tool runs, so generation speed
    // cannot be separated from tool time: null rather than a wrong number.
    buildersTokPerSec = null;
    crossCheck.fromTranscripts = { ...billedTokens(builderTokens), reasoning: builderTokens.reasoning };
    const resultLine = stream.resultLines.length ? stream.resultLines[stream.resultLines.length - 1] : null;
    const usage = resultLine ? modelUsageTokens(resultLine.modelUsage) : null;
    if (usage) {
      crossCheck.reportedByResult = minusTokens(usage, opusTokens);
      crossCheck.match = withinTolerance(crossCheck.reportedByResult, builderTokens);
    }
  }

  // Wall time, to the final result event or the cap.
  const startedAt = toMs(run.startedAt);
  const promptSentAt = toMs(run.promptSentAt);
  const finalResultAt = toMs(run.finalResultAt);
  const endedAt = toMs(run.endedAt);
  const endForWall = finalResultAt ?? endedAt;
  const wallMs = promptSentAt !== null && endForWall !== null ? endForWall - promptSentAt : null;
  // The task's own cap, so the flag and the report never assume Shuttle's 35
  // minutes: a run is at the cap when the harness says so, or when its wall
  // time reached the cap it was given (75 min for Ballast).
  const capMs = typeof run.capMs === "number" && Number.isFinite(run.capMs) && run.capMs > 0 ? run.capMs : null;
  const capHit = run.capHit === true || (capMs !== null && wallMs !== null && wallMs >= capMs);
  const smokeTimes = smokePassTimes({ run, stream, foremanTasks });
  const firstSmoke = smokeTimes.length ? smokeTimes[0] : null;
  const toFirstSmokePassMs = firstSmoke !== null && promptSentAt !== null ? firstSmoke - promptSentAt : null;

  // Limits: probes around the run, and the rate_limit_event lines inside it.
  const firstRate = stream.rateLimits.length ? stream.rateLimits[0] : null;
  const lastRate = stream.rateLimits.length ? stream.rateLimits[stream.rateLimits.length - 1] : null;
  const streamWindows = (event) => (event ? { fiveHour: event.fiveHour, sevenDay: event.sevenDay } : null);

  // Cost from the shared price table.
  const models = prices && isRec(prices.models) ? prices.models : null;
  const claudeCost = models ? costOf(opusTokens, models[CLAUDE_PRICE_MODEL]) : null;
  const builderCost = models
    ? costOf(builderTokens, models[isForeman ? BUILDER_PRICE_MODEL : CLAUDE_PRICE_MODEL], isForeman)
    : null;
  const costKnown = claudeCost !== null && builderCost !== null;
  const opusCostUsd = costKnown ? claudeCost : null;
  const buildersCostUsd = costKnown ? builderCost : null;

  // What the CLI itself says the session cost. `total_cost_usd` is a running
  // total for the session (checked on 2.1.330: 3.43, 3.77, 3.94, 3.97 over four
  // turns), so the last result line holds the whole run.
  const reportedResults = stream.resultLines.filter((line) => line.costUsd !== null);
  const opusCostReported = reportedResults.length ? reportedResults[reportedResults.length - 1].costUsd : null;
  // For a C run, modelUsage's costUSD covers the orchestrator and every
  // subagent. The orchestrator's share is what our table charges for its
  // tokens, so the rest is the builders' reported cost.
  let buildersCostReported = null;
  if (!isForeman && opusCostUsd !== null) {
    const lastResult = stream.resultLines.length ? stream.resultLines[stream.resultLines.length - 1] : null;
    const entries = lastResult && isRec(lastResult.modelUsage) ? Object.values(lastResult.modelUsage) : [];
    const reported = entries.filter((entry) => isRec(entry) && typeof entry.costUSD === "number" && Number.isFinite(entry.costUSD));
    if (reported.length) {
      const modelUsageCost = reported.reduce((n, entry) => n + entry.costUSD, 0);
      buildersCostReported = Math.max(0, modelUsageCost - opusCostUsd);
    }
  }
  // The Claude side against the CLI's own number: orchestrator plus, for a C
  // run, the subagents (an F run's builders are DeepSeek and are not in it).
  const ourClaudeCost = costKnown ? opusCostUsd + (isForeman ? 0 : buildersCostUsd) : null;
  const costMismatch = within(ourClaudeCost, opusCostReported, COST_TOLERANCE) === false;
  const totalTokens = billedTokens({
    input: opusTokens.input + builderTokens.input,
    output: opusTokens.output + builderTokens.output,
    cacheRead: opusTokens.cacheRead + builderTokens.cacheRead,
    cacheWrite: opusTokens.cacheWrite + builderTokens.cacheWrite,
  });

  // Tool calls, by name, each tool_use block once.
  const seenCalls = new Set();
  const toolCallsByName = {};
  let toolCalls = 0;
  for (const use of stream.toolUses) {
    if (!use.name) continue;
    if (use.id) {
      if (seenCalls.has(use.id)) continue;
      seenCalls.add(use.id);
    }
    toolCalls += 1;
    toolCallsByName[use.name] = (toolCallsByName[use.name] || 0) + 1;
  }

  const overConcurrency = peak > MAX_CONCURRENCY;
  const claudeFive = windowDelta(isRec(limitsBefore) ? limitsBefore.claude?.fiveHour : null, isRec(limitsAfter) ? limitsAfter.claude?.fiveHour : null, { detectReset: true });
  const claudeSeven = windowDelta(isRec(limitsBefore) ? limitsBefore.claude?.sevenDay : null, isRec(limitsAfter) ? limitsAfter.claude?.sevenDay : null, { detectReset: true });
  const flags = [];
  if (claudeFive.reset || claudeSeven.reset) flags.push("window-reset");
  if (overConcurrency) flags.push("over-concurrency");
  if (capHit) flags.push("cap-hit");
  if (finalResultAt === null) flags.push("no-final-result");
  if (crossCheck.match === false) flags.push("modelUsage-mismatch");
  if (costMismatch) flags.push("cost-mismatch");
  if (!streamText) flags.push("no-stream");
  if (!limitsBefore) flags.push("no-limits-before");
  if (!limitsAfter) flags.push("no-limits-after");
  if (isForeman && foremanTasks.length === 0) flags.push("no-foreman-tasks");
  if (!isForeman && transcripts.length === 0) flags.push("no-transcripts");
  if (!costKnown) flags.push("no-prices");
  flags.sort();

  return {
    id: str(run.id),
    arm,
    // Which benchmark task this run belongs to. A run.json without `task` was
    // recorded before Ballast existed, so it means Shuttle.
    task: str(run.task) || "shuttle",
    stretch: run.stretch === true,
    pilot: run.pilot === true,
    // Carried so report/data.mjs can exclude launch checks and dry runs.
    smoke: run.smoke === true,
    dryRun: run.dryRun === true,
    wall: {
      ms: wallMs,
      toFirstSmokePassMs,
      capHit,
      capMs,
      nudges: Array.isArray(run.nudges) ? run.nudges.length : 0,
      startedAt: startedAt === null ? promptSentAt : startedAt,
    },
    opus: {
      model: parse.model ?? (str(run.model) || null),
      calls: stream.assistantIds.size,
      tokens: billedTokens(opusTokens),
      firstCallCacheRead,
      costUsd: opusCostUsd,
      // The CLI's own total_cost_usd for the session. In a C run it covers the
      // subagents too, so it is not the orchestrator's share; do not add the
      // builders' reported cost to it.
      costUsdReported: opusCostReported,
      tokPerSec: opusSpeed,
    },
    builders: {
      kind: builderKind,
      count: builderCount,
      peakConcurrency: peak,
      tokens: { ...billedTokens(builderTokens), reasoning: builderTokens.reasoning },
      costUsd: buildersCostUsd,
      // C only: modelUsage's costUSD minus the orchestrator's priced share,
      // so it already sits inside opus.costUsdReported.
      costUsdReported: buildersCostReported,
      tokPerSec: buildersTokPerSec,
      questions: builderQuestions,
      retries,
      modelUsageCrossCheck: crossCheck,
    },
    totals: {
      tokens: totalTokens,
      costUsd: costKnown ? opusCostUsd + buildersCostUsd : null,
    },
    limits: {
      claude: {
        fiveHour: claudeFive,
        sevenDay: claudeSeven,
        streamFirst: streamWindows(firstRate),
        streamLast: streamWindows(lastRate),
      },
      go: {
        rolling: windowDelta(isRec(limitsBefore) ? limitsBefore.go?.rolling : null, isRec(limitsAfter) ? limitsAfter.go?.rolling : null),
        weekly: windowDelta(isRec(limitsBefore) ? limitsBefore.go?.weekly : null, isRec(limitsAfter) ? limitsAfter.go?.weekly : null),
      },
    },
    process: {
      toolCalls,
      toolCallsByName,
      builderCount,
      peakConcurrency: peak,
      overConcurrency,
      builderQuestions,
      autoRetries: retries,
      apiRetries: stream.apiRetries,
    },
    prices: { date: prices && str(prices.date) ? str(prices.date) : null, source: prices ? "bench/prices.json" : null },
    flags,
  };
}
