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
  modelMs: number;            // sum of step_start -> step_finish durations
  outputSamples: { at: number; output: number }[]; // one per step_finish
  steps: { at: number; tokens: Tokens; costUsd: number }[]; // one per step_finish, at its end
  lastAt: number | null;
}

const TITLE_MAX = 160;
const TOOL_TITLE_MAX = 120;
const OUTPUT_TAIL_LINES = 40;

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

export function parseOpencode(raw: string, ctx: { task: string; project: ProjectKey; cwd?: string }): OpencodeParse {
  const tokens: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const outputSamples: { at: number; output: number }[] = [];
  const steps: { at: number; tokens: Tokens; costUsd: number }[] = [];
  const actor: Actor = `builder:${ctx.task}`;
  const byId = new Map<string, Action>();
  const order: string[] = [];
  let costUsd = 0;
  let modelMs = 0;
  let lastAt: number | null = null;
  let stepStart: number | null = null;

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
      continue;
    }

    if (type === "step_finish") {
      if (stepStart !== null && at > stepStart) modelMs += at - stepStart;
      stepStart = null;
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
      outputSamples.push({ at, output: stepTokens.output });
      steps.push({ at, tokens: stepTokens, costUsd: stepCost });
      continue;
    }

    if (type === "text" || type === "reasoning") {
      const text = str(part.text);
      if (!text) continue;
      const thinking = type === "reasoning" || str(part.type) === "reasoning";
      const id = str(part.id) || str(part.partID) || `text:${index}`;
      put(textAction(id, at, ctx, actor, thinking ? "thinking" : "text", text));
      continue;
    }

    if (type === "tool_use") {
      const tool = str(part.tool);
      if (!tool || isForemanTool(tool)) continue; // the foreman log covers these
      const state = isRec(part.state) ? part.state : {};
      const input = isRec(state.input) ? state.input : {};
      const bits = classifyTool(tool, input, state, ctx.task, ctx.cwd);
      const id = str(part.id) || str(part.callID) || str(part.partID) || `tool:${index}`;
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
  return { actions, tokens, costUsd, modelMs, outputSamples, steps, lastAt };
}

export function speedOf(
  p: Pick<OpencodeParse, "tokens" | "modelMs" | "outputSamples">,
  now: number,
): Speed {
  const avgTokPerSec = p.modelMs >= 1000 ? p.tokens.output / (p.modelMs / 1000) : null;
  const recent = p.outputSamples.filter((s) => s.at > now - 60_000);
  const recentTokPerSec = recent.length ? recent.reduce((n, s) => n + s.output, 0) / 60 : null;
  return { avgTokPerSec, recentTokPerSec };
}
