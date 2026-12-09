// Metrics from a builder's OpenCode event stream (events.jsonl), foreman's
// log, and the task's diff.
import fs from "node:fs";

export const emptyTokens = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });

export function addTokens(into, t = {}) {
  for (const k of Object.keys(into)) into[k] += Number(t[k]) || 0;
  return into;
}

// One pass over events.jsonl: steps (step_finish), tool calls by tool name,
// tool errors (state.status "error"), tool time, tokens and cost summed from
// step_finish parts, run errors, and the first and last event time.
export function eventMetrics(file) {
  const out = {
    steps: 0, toolCalls: 0, toolsByName: {}, toolErrors: 0, toolErrorsByName: {}, toolSeconds: 0,
    tokens: emptyTokens(), cost: 0, runErrors: 0, firstEventAt: null, lastEventAt: null,
  };
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return out; }
  let first = Infinity, last = -Infinity;
  for (const raw of text.split("\n")) {
    if (!raw.startsWith("{")) continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) { first = Math.min(first, ts); last = Math.max(last, ts); }
    const p = e.part || {};
    if (e.type === "step_finish") {
      out.steps += 1;
      out.cost += Number(p.cost) || 0;
      const k = p.tokens || {};
      addTokens(out.tokens, { input: k.input, output: k.output, reasoning: k.reasoning, cacheRead: k.cache?.read, cacheWrite: k.cache?.write });
    } else if (e.type === "tool_use") {
      const name = p.tool || "unknown";
      out.toolCalls += 1;
      out.toolsByName[name] = (out.toolsByName[name] || 0) + 1;
      if (p.state?.status === "error") {
        out.toolErrors += 1;
        out.toolErrorsByName[name] = (out.toolErrorsByName[name] || 0) + 1;
      }
      const t = p.state?.time;
      if (t && Number(t.end) > Number(t.start)) out.toolSeconds += (Number(t.end) - Number(t.start)) / 1000;
    } else if (e.type === "error") out.runErrors += 1;
  }
  if (Number.isFinite(first)) out.firstEventAt = new Date(first).toISOString();
  if (Number.isFinite(last)) out.lastEventAt = new Date(last).toISOString();
  out.cost = Math.round(out.cost * 1e8) / 1e8;
  out.toolSeconds = Math.round(out.toolSeconds * 10) / 10;
  return out;
}

// Generated tokens (output + reasoning) per wall minute.
export function outTokPerMin(tokens, wallMin) {
  if (!(wallMin > 0)) return null;
  return Math.round(((tokens.output || 0) + (tokens.reasoning || 0)) / wallMin);
}

// The long-command watchdog's kills for one task: log.jsonl lines with kind
// "killed" addressed to the task.
export function watchdogKills(logFile, id) {
  let text = "";
  try { text = fs.readFileSync(logFile, "utf8"); } catch { return []; }
  const out = [];
  for (const raw of text.split("\n")) {
    if (!raw.includes(id) || !raw.includes('"killed"')) continue;
    try {
      const e = JSON.parse(raw);
      if (e.kind === "killed" && e.to === id) out.push({ t: e.t, text: String(e.text || "").slice(0, 500) });
    } catch { /* a torn line */ }
  }
  return out;
}

// A path that looks like a test file (JS/TS, Swift, Python conventions).
export function isTestFile(p) {
  return /(^|\/)(test|tests|__tests__|spec|Tests)\//.test(p)
    || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p)
    || /Tests?\.swift$/.test(p)
    || /(^|\/)test_[^/]+\.py$/.test(p);
}

// Test files the builder added or changed, from `git diff --name-status`.
export function testFileChanges(nameStatus) {
  const out = { added: 0, modified: 0, deleted: 0, files: [] };
  for (const line of String(nameStatus || "").split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    const status = parts[0][0];
    const file = parts.at(-1);
    if (!isTestFile(file)) continue;
    if (status === "A" || status === "C") out.added += 1;
    else if (status === "D") out.deleted += 1;
    else out.modified += 1;
    out.files.push({ status, file });
  }
  return out;
}
