// Turn one builder's OpenCode event stream (events.jsonl from
// `opencode run --format json`) into Action rows for the dashboard.
//
// Pure: it takes the file's text and returns data. No file reading here.
// Token and cost rules follow src/core.js `events()`.
import type { Action, ActionKind, ActionStatus, Actor, ProjectKey, Speed, Tokens } from "../../shared/types.ts";

export interface OpencodeParse {
  actions: Action[];          // oldest first
  tokens: Tokens;
  costUsd: number;
  genMs: number;              // sum of the per-step generation time (see speedOf)
  genOutput: number;          // generated tokens (output + reasoning) of the steps that have one
  // One per step_finish, at its end. `output` counts text and reasoning tokens,
  // `genMs` is that step's generation time (never 0).
  outputSamples: { at: number; output: number; genMs: number }[];
  steps: { at: number; tokens: Tokens; costUsd: number; genMs: number }[]; // one per step_finish, at its end
  lastAt: number | null;
}

const TITLE_MAX = 160;
const TOOL_TITLE_MAX = 120;
const OUTPUT_TAIL_LINES = 40;
// A tool whose input JSON is at least this long carried the model's own words
// in its input (a write, an edit, a heredoc), so its window is generation time.
// A shorter input is a path, a pattern or a command: its window is the tool
// running. See the rule at speedOf.
const CONTENT_INPUT_CHARS = 600;

// Tool names seen in real streams, plus the aliases other agents use for the
// same work. Matching is case-insensitive on the bare name.
const SHELL_TOOLS = new Set(["shell", "bash", "sh", "zsh", "exec", "run", "terminal", "cmd", "powershell", "command"]);
const READ_TOOLS = new Set(["read", "readfile", "read_file", "view", "cat"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "multi_edit", "patch", "apply_patch", "str_replace", "replace"]);
const WRITE_TOOLS = new Set(["write", "writefile", "write_file", "create", "createfile"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "list", "ls", "search", "find", "ripgrep"]);
const WEB_TOOLS = new Set(["webfetch", "web_fetch", "websearch", "web_search", "fetch", "browse"]);

const INPUT_KEYS = ["command", "path", "filePath", "file_path", "pattern", "query", "url", "description", "code", "prompt"];

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+$/, "");
  return flat.length > max ? flat.slice(0, Math.max(0, max - 1)) + "…" : flat;
}

// The first non-blank line: Action.title is one line by contract.
function firstLine(s: string, max = TITLE_MAX): string {
  for (const line of s.split("\n")) {
    const t = line.trim();
    if (t) return clip(t, max);
  }
  return "";
}

// Everything after the first non-blank line, or undefined when there is none.
function restOf(s: string): string | undefined {
  const lines = s.split("\n");
  const i = lines.findIndex((l) => l.trim());
  if (i < 0) return undefined;
  const rest = lines.slice(i + 1).join("\n").trim();
  return rest ? rest : undefined;
}

function tailLines(s: string, n = OUTPUT_TAIL_LINES): string {
  const lines = s.replace(/\n$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

function lineCount(s: string): number {
  if (!s) return 0;
  return s.replace(/\n$/, "").split("\n").length;
}

// Paths inside the builder's worktree show as repo-relative paths. The
// worktree always lives at <root>/.foreman/wt/<task>/, so the task id is
// enough to find the cut point without knowing the root.
function relPath(p: string, task: string): string {
  const marker = `/.foreman/wt/${task}/`;
  const i = p.indexOf(marker);
  return i >= 0 ? p.slice(i + marker.length) : p;
}

function pathOf(input: Rec): string {
  return str(input.path) || str(input.filePath) || str(input.file_path) || str(input.file) || str(input.filename);
}

// Builders often prefix every command with `cd /abs/worktree && ` because the
// shell tool starts in the worktree anyway. That prefix is noise in the title
// once the path is this task's own worktree (or a folder inside it).
const CD_PREFIX = /^cd\s+(?:"([^"]*)"|'([^']*)'|(\S+))\s*(?:&&|;)\s*/;

function isInWorktree(target: string, task: string, cwd?: string): boolean {
  const clean = target.replace(/\/+$/, "");
  if (cwd) {
    const root = cwd.replace(/\/+$/, "");
    if (clean === root || clean.startsWith(root + "/")) return true;
  }
  const marker = `/.foreman/wt/${task}`;
  const i = clean.indexOf(marker);
  if (i < 0) return false;
  const end = i + marker.length;
  return clean.length === end || clean[end] === "/";
}

// The command as shown in a title: one `cd <own worktree> &&` prefix removed.
function withoutWorktreeCd(command: string, task: string, cwd?: string): string {
  const match = CD_PREFIX.exec(command);
  if (!match) return command;
  const target = match[1] ?? match[2] ?? match[3] ?? "";
  const rest = command.slice(match[0].length);
  if (!rest.trim() || !isInWorktree(target, task, cwd)) return command;
  return rest;
}

function statusOf(raw: string): ActionStatus {
  switch (raw) {
    case "error":
      return "error";
    case "completed":
    case "complete":
    case "success":
    case "done":
      return "ok";
    case "pending":
    case "running":
    case "started":
    case "in_progress":
      return "running";
    default:
      return "running";
  }
}

function durationOf(state: Rec): number | undefined {
  const time = state.time;
  if (!isRec(time)) return undefined;
  const start = toMs(time.start);
  const end = toMs(time.end);
  if (start === null || end === null || end < start) return undefined;
  return end - start;
}

// The most telling bit of a tool input, flattened to one line.
function shortInput(input: Rec): string {
  for (const key of INPUT_KEYS) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) return clip(v.trim().split("\n")[0].trim(), TOOL_TITLE_MAX);
  }
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.trim()) return clip(v.trim().split("\n")[0].trim(), TOOL_TITLE_MAX);
    if (typeof v === "number") return String(v);
  }
  return "";
}

function isForemanTool(name: string): boolean {
  return /^foreman[._:-]/i.test(name) || /^mcp__foreman/i.test(name);
}

function bareName(tool: string): string {
  return tool.replace(/^mcp__[^_]+__/i, "").toLowerCase();
}

interface ToolBits {
  kind: ActionKind;
  title: string;
  output?: string;
}

function classifyTool(tool: string, input: Rec, state: Rec, task: string, cwd?: string): ToolBits {
  const name = bareName(tool);
  const rawOutput = str(state.output);
  const path = pathOf(input);

  // OpenCode's code mode: it runs JavaScript, not a shell command, so it is a
  // generic tool. The first line of the code names it.
  if (name === "execute") {
    const code = str(input.code) || str(input.command) || str(input.script);
    return { kind: "tool", title: clip(code ? `code: ${firstLine(code)}` : tool, TOOL_TITLE_MAX) };
  }

  if (SHELL_TOOLS.has(name)) {
    const command = (str(input.command) || str(input.cmd) || str(input.code) || str(input.script)).trim();
    if (!command) return { kind: "command", title: tool, output: rawOutput ? tailLines(rawOutput) : undefined };
    const shown = withoutWorktreeCd(command, task, cwd);
    const title = firstLine(shown) || tool;
    let output: string | undefined;
    if (rawOutput.trim()) output = tailLines(rawOutput);
    // The dropped `cd` prefix still matters for what ran: keep the whole
    // command as the output when there is nothing else to show.
    else if (shown !== command) output = `$ ${tailLines(command)}`;
    return { kind: "command", title, output };
  }

  if (READ_TOOLS.has(name)) {
    return { kind: "read", title: path ? relPath(path, task) : tool };
  }

  if (EDIT_TOOLS.has(name)) {
    const rawEdits: unknown[] = Array.isArray(input.edits) ? input.edits : [];
    const edits = rawEdits.filter(isRec);
    const olds = [input.oldString, ...edits.map((e) => e.oldString)].filter((v): v is string => typeof v === "string");
    const news = [input.newString, ...edits.map((e) => e.newString)].filter((v): v is string => typeof v === "string");
    const added = news.reduce((n, s) => n + lineCount(s), 0);
    const removed = olds.reduce((n, s) => n + lineCount(s), 0);
    const bits: ToolBits = { kind: "edit", title: path ? relPath(path, task) : tool };
    if (news.length || olds.length) bits.output = `+${added} -${removed}`;
    return bits;
  }

  if (WRITE_TOOLS.has(name)) {
    const content = str(input.content);
    return { kind: "write", title: path ? relPath(path, task) : tool, output: `${lineCount(content)} lines` };
  }

  if (SEARCH_TOOLS.has(name)) {
    const pattern = str(input.pattern) || str(input.query) || str(input.glob) || path || tool;
    const where = path && path !== pattern ? ` in ${relPath(path, task)}` : "";
    return { kind: "search", title: clip(pattern + where, TITLE_MAX) };
  }

  if (WEB_TOOLS.has(name)) {
    return { kind: "web", title: clip(str(input.url) || str(input.query) || str(input.prompt) || tool, TITLE_MAX) };
  }

  const extra = shortInput(input);
  return { kind: "tool", title: clip(extra ? `${tool} ${extra}` : tool, TOOL_TITLE_MAX) };
}

function textAction(
  id: string, at: number, ctx: { task: string; project: ProjectKey },
  actor: Actor, kind: ActionKind, text: string,
): Action {
  const title = firstLine(text);
  const action: Action = { id, at, project: ctx.project, actor, task: ctx.task, kind, title, status: "ok" };
  // The title is the first line; the output is only what follows it, so the
  // first line is never repeated.
  const output = restOf(text);
  if (output) action.output = output;
  return action;
}

// The fastest generation speed taken as real for one step. Builder models stream
// at roughly 50-400 tok/s; anything far above that is a timing artefact.
export const MAX_GEN_TOK_PER_SEC = 1000;

export function parseOpencode(raw: string, ctx: { task: string; project: ProjectKey; cwd?: string }): OpencodeParse {
  const tokens: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const outputSamples: OpencodeParse["outputSamples"] = [];
  const steps: OpencodeParse["steps"] = [];
  const actor: Actor = `builder:${ctx.task}`;
  const byId = new Map<string, Action>();
  const order: string[] = [];
  let costUsd = 0;
  let genMs = 0;
  let genOutput = 0;
  let lastAt: number | null = null;
  let stepStart: number | null = null;

  // Windows of the parts of the step that is open, by part id:
  // - "text": a text or reasoning part, the model emitting tokens;
  // - "long": a tool whose input carries the model's own words (a write, an
  //   edit, a heredoc), so its window is generation;
  // - "short": any other tool, whose window is mostly the tool running.
  type PartKind = "text" | "long" | "short";
  let stepParts = new Map<string, { start: number; end: number; open: boolean; kind: PartKind }>();

  // Remember one part's window; the same part can arrive again as it changes,
  // so the earliest start and the latest end win. `open` marks a part whose
  // end has not arrived yet (it is still generating when the step finishes).
  const keepPart = (id: string, start: number | null, end: number | null, kind: PartKind): void => {
    if (start === null) return;
    const open = end === null || end < start;
    const stop = open ? start : end;
    const prev = stepParts.get(id);
    if (!prev) {
      stepParts.set(id, { start, end: stop, open, kind });
      return;
    }
    stepParts.set(id, {
      start: Math.min(prev.start, start),
      end: Math.max(prev.end, stop),
      open: prev.open && open,
      kind,
    });
  };

  // Generation time of the step that just finished. speedOf documents why.
  const generationMs = (finish: number, windowOnly = false): number => {
    const parts = [...stepParts.values()];

    // Old logs (no reasoning/text part times): the step window minus the short
    // tool windows, with the latest non-exec part end counting as model time.
    const fallback = (): number => {
      let start = stepStart;
      for (const part of parts) if (start === null || part.start < start) start = part.start;
      if (start === null) return 0;
      let exec = 0;
      let covered: number | null = null;
      for (const span of parts.filter((part) => part.kind === "short").sort((a, b) => a.start - b.start)) {
        if (covered === null || span.start > covered) {
          exec += span.end - span.start;
          covered = span.end;
        } else if (span.end > covered) {
          exec += span.end - covered;
          covered = span.end;
        }
      }
      let end = Math.max(start, finish - exec);
      // A text part that ends after the tool time was taken off is still model
      // time (it never overlaps execution in practice).
      for (const part of parts) if (part.kind !== "short" && part.end > end) end = part.end;
      return Math.max(0, Math.min(end, finish) - start);
    };

    // New logs: the union of the reasoning, text and long-input windows,
    // starting at the first reasoning/text part start. Prefill before the
    // first delta and the time a short tool ran are outside that union.
    const meaningful = parts.filter((part) => part.kind === "text");
    if (windowOnly || !meaningful.length) return fallback();
    const start = Math.min(...meaningful.map((part) => part.start));
    const spans = parts
      .filter((part) => part.kind !== "short")
      .map((part) => ({
        start: Math.max(part.start, start),
        end: Math.min(part.open ? finish : part.end, finish),
      }))
      .filter((span) => span.end > span.start)
      .sort((a, b) => a.start - b.start);
    let total = 0;
    let covered: number | null = null;
    for (const span of spans) {
      if (covered === null || span.start > covered) {
        total += span.end - span.start;
        covered = span.end;
      } else if (span.end > covered) {
        total += span.end - covered;
        covered = span.end;
      }
    }
    return Math.max(0, Math.min(total, finish - start));
  };

  // One Action per call id: the same tool call arrives again as its state
  // changes. The first timestamp and position win; the last state wins.
  const put = (action: Action): void => {
    const prev = byId.get(action.id);
    if (prev) {
      byId.set(action.id, { ...action, at: prev.at });
      return;
    }
    byId.set(action.id, action);
    order.push(action.id);
  };

  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // a non-JSON line from the CLI, ignore it
    }
    if (!isRec(parsed)) continue;

    const at = toMs(parsed.timestamp);
    if (at === null) continue;
    if (lastAt === null || at > lastAt) lastAt = at;

    const type = str(parsed.type);
    const part = isRec(parsed.part) ? parsed.part : {};

    if (type === "step_start") {
      stepStart = at;
      stepParts = new Map();
      continue;
    }

    if (type === "step_finish") {
      let stepGenMs = generationMs(at);
      const stepWindowMs = generationMs(at, true); // before the step's parts are reset below
      const stepRawMs = stepStart === null ? 0 : Math.max(0, at - stepStart);
      stepStart = null;
      stepParts = new Map();
      const stepCost = num(part.cost);
      costUsd += stepCost;
      const k = isRec(part.tokens) ? part.tokens : {};
      const cache = isRec(k.cache) ? k.cache : {};
      const stepTokens: Tokens = {
        input: num(k.input),
        output: num(k.output),
        reasoning: num(k.reasoning),
        cacheRead: num(cache.read),
        cacheWrite: num(cache.write),
      };
      tokens.input += stepTokens.input;
      tokens.output += stepTokens.output;
      tokens.reasoning += stepTokens.reasoning;
      tokens.cacheRead += stepTokens.cacheRead;
      tokens.cacheWrite += stepTokens.cacheWrite;
      const generated = stepTokens.output + stepTokens.reasoning;
      // A provider that sends reasoning or text in one block leaves part windows
      // of a few ms, so the part-based time gives rates like 500,000 tok/s. Then
      // use the step's window minus tool time, else the whole step window; if
      // even that is implausible, leave the step out of the speed figures (its
      // tokens still count).
      if (stepGenMs > 0 && generated > 0 && generated / (stepGenMs / 1000) > MAX_GEN_TOK_PER_SEC) {
        const plausible = (ms: number) => ms > 0 && generated / (ms / 1000) <= MAX_GEN_TOK_PER_SEC;
        // The step window minus tool time, else the whole step window (a lower bound on speed).
        stepGenMs = plausible(stepWindowMs) ? stepWindowMs : plausible(stepRawMs) ? stepRawMs : 0;
      }
      if (stepGenMs > 0 && generated > 0) {
        genMs += stepGenMs;
        genOutput += generated;
        outputSamples.push({ at, output: generated, genMs: stepGenMs });
      }
      steps.push({ at, tokens: stepTokens, costUsd: stepCost, genMs: stepGenMs });
      continue;
    }

    if (type === "text" || type === "reasoning") {
      const text = str(part.text);
      const time = isRec(part.time) ? part.time : null;
      // `opencode run --format json --thinking` writes start/end; the service's
      // own parts use created/completed. Accept both.
      const start = time ? toMs(time.start) ?? toMs(time.created) : null;
      const end = time ? toMs(time.end) ?? toMs(time.completed) : null;
      const id = str(part.id) || str(part.partID) || `text:${index}`;
      keepPart(id, start, end, "text");
      const thinking = type === "reasoning" || str(part.type) === "reasoning";

      if (thinking) {
        // An empty reasoning part is still real: the model reports thinking
        // time with nothing to show. Keep a row with no output, so the UI
        // shows "Thought for Xs" without an expander.
        if (!text && start === null && end === null) continue;
        const action: Action = {
          id,
          at,
          project: ctx.project,
          actor,
          task: ctx.task,
          kind: "thinking",
          title: firstLine(text) || "Thought",
          status: "ok",
        };
        // The whole reasoning text: the row shows the duration and reveals
        // this text when expanded, so the first line must not be cut off.
        if (text) action.output = text;
        if (start !== null && end !== null && end >= start) action.durationMs = end - start;
        put(action);
        continue;
      }

      if (!text) continue;
      put(textAction(id, at, ctx, actor, "text", text));
      continue;
    }

    if (type === "tool_use") {
      const tool = str(part.tool);
      if (!tool || isForemanTool(tool)) continue; // the foreman log covers these
      const state = isRec(part.state) ? part.state : {};
      const input = isRec(state.input) ? state.input : {};
      const bits = classifyTool(tool, input, state, ctx.task, ctx.cwd);
      const id = str(part.id) || str(part.callID) || str(part.partID) || `tool:${index}`;
      const time = isRec(state.time) ? state.time : null;
      keepPart(
        id,
        time ? toMs(time.start) : null,
        time ? toMs(time.end) : null,
        JSON.stringify(input).length >= CONTENT_INPUT_CHARS ? "long" : "short",
      );
      const action: Action = {
        id,
        at,
        project: ctx.project,
        actor,
        task: ctx.task,
        kind: bits.kind,
        title: bits.title,
        status: statusOf(str(state.status)),
      };
      if (bits.output) action.output = bits.output;
      const durationMs = durationOf(state);
      if (durationMs !== undefined) action.durationMs = durationMs;
      put(action);
      continue;
    }

    if (type === "error") {
      const err = isRec(parsed.error) ? parsed.error : {};
      const message = str(err.message) || str(parsed.message) || "error";
      const action: Action = {
        id: `error:${index}`,
        at,
        project: ctx.project,
        actor,
        task: ctx.task,
        kind: "error",
        title: firstLine(message),
        status: "error",
      };
      const output = restOf(message);
      if (output) action.output = output;
      put(action);
    }
  }

  const actions = order
    .map((id) => byId.get(id))
    .filter((a): a is Action => a !== undefined)
    .sort((a, b) => a.at - b.at); // oldest first; Array.sort is stable
  return { actions, tokens, costUsd, genMs, genOutput, outputSamples, steps, lastAt };
}

// True generation speed, from the event stream's own part timestamps.
//
// What the data holds:
// - text parts, and reasoning parts once `--thinking` is on, carry
//   `time.start` (first streamed delta) and `time.end` (last delta). These are
//   the windows where the model was actually emitting tokens.
// - tool parts carry `state.time.start`/`end`. The window covers the model
//   writing the call's input and then the tool running. A tool with a short
//   input (a path, a pattern, a command: under CONTENT_INPUT_CHARS) is almost
//   all execution; a tool that carries the model's words in its input (write,
//   edit, a heredoc) is generation.
// - `step_start` to the first delta is prompt prefill, and the gap between
//   step_finish and the next step_start is the harness building the next
//   request, so neither is inside a part window.
//
// The rule, per finished step:
// - When the step has reasoning/text part times (new logs), generation time is
//   the union of the reasoning, text and long-input tool windows, starting at
//   the first reasoning/text part start. That drops the prefill and the time a
//   short tool ran; windows that overlap count once.
// - Without those part times (old logs, or a step that emitted no text), the
//   fallback is the step window (step_start to step_finish) minus the short
//   tool windows, with the latest non-exec part end counting as model time.
//
// A step left with no generation time (a long command and a handful of tokens)
// is not part of the speed at all, so its tokens cannot inflate the ratio
// either.
export function speedOf(
  p: Pick<OpencodeParse, "genMs" | "genOutput" | "outputSamples">,
  now: number,
): Speed {
  const avgTokPerSec = p.genMs >= 1000 ? p.genOutput / (p.genMs / 1000) : null;
  const recent = p.outputSamples.filter((s) => s.at > now - 60_000);
  const recentMs = recent.reduce((n, s) => n + s.genMs, 0);
  const recentTokPerSec =
    recent.length && recentMs > 0
      ? recent.reduce((n, s) => n + s.output, 0) / (recentMs / 1000)
      : null;
  return { avgTokPerSec, recentTokPerSec };
}
