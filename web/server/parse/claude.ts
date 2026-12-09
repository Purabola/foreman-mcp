// Turn Claude Code's stream-json output into Action rows, tokens and
// rate-limit data for the Opus pane.
//
// Pure: it takes the text of one Opus session file plus the project and
// session it belongs to, and returns data. No file reads, no process.
// The shapes come from docs/opus-headless.md and from a recorded stream:
// `system/init`, `assistant`, `user` (tool results), `stream_event`,
// `rate_limit_event` and `result`.
//
// A session file is the raw stream lines, each stamped with `t` (epoch ms) by
// the manager, plus the times that make generation speed possible: an
// `assistant` line's `tStart` (when its message_start arrived) and its `tFirst`
// (when the first content_block_delta of that message arrived). Generation time
// is tFirst -> t; tStart is kept because a file from before tFirst existed
// still shows it. A line without tFirst is left out of the speed: with only
// tStart it would mean something else (prompt reading included).
//
// An `assistant` line may also carry `thinkingTimes: [{index,start,end}]`: the
// manager's receive times for each thinking block's stream edges, which become
// the `durationMs` of the "Thought for 7s" rows.
//
// One API message can be written as several `assistant` lines with the same
// message id, one content block per line (claude 2.1.330 does this, with
// stop_reason null on each). A block's index is then its position in the whole
// message: the blocks of the earlier lines of that id come first. The thinking
// times are grouped per message id too, and they usually arrive on a later line
// than the thinking block, so a thought may gain its duration after its row was
// first written.
//
// The usage on those split lines is repeated for the whole message and its
// output_tokens is the message_start placeholder (1 to a few dozen, also for a
// 67 KB tool call that took four minutes). So a message's tokens are counted in
// this order:
//   1. the manager's `message_usage` record ({type, id, usage, t}) for that
//      message, written from the message_delta usage at its end: exact;
//   2. a line of it with a stop_reason (the CLI versions that send whole
//      messages): exact, as before;
//   3. otherwise nothing here: the turn's `result` line has the turn's real
//      usage (all of its messages) and is counted once, with the turn's summed
//      generation time as its speed.
// Generation time is always grouped per message: its tFirst to the receive time
// of its last line, capped at GEN_MAX_MS.
import type {
  Action,
  ActionKind,
  OpusPhase,
  ProjectKey,
  RateWindow,
  Speed,
  Tokens,
} from "../../shared/types.ts";

export interface ClaudeParseOptions {
  project: ProjectKey;
  session: string;
  // Time for a line without its own `t`: the manager stamps every line.
  atFor?: (index: number) => number;
}

export interface RateWindows {
  fiveHour?: RateWindow;
  sevenDay?: RateWindow;
}

// Context diagnostics for one session file. `used` and `startupTokens` are the
// input size of model calls (input + cache read + cache write); `contextWindow`
// is the model's real window as the result line reports it; the rest comes from
// the `system` lines: init reports skills, MCP servers and tools, and every
// compact_boundary is one compaction.
export interface ClaudeContextParse {
  used: number | null;           // the last complete model call
  startupTokens: number | null;  // the first complete call of the current process
  contextWindow: number | null;  // from result.modelUsage
  compactions: number;
  lastCompactAt: number | null;
  skills: string[];
  mcpServers: string[];          // connected ones from system/init
  toolCount: number;
}

export interface ClaudeParse {
  actions: Action[];            // oldest first
  tokens: Tokens;               // summed over complete assistant messages (or a turn's result line)
  // One per counted model call: when it finished, its tokens, and its
  // generation time (first streamed delta to the last line, null when the call
  // predates tFirst). A turn whose messages had no usage of their own is one
  // sample from its result line, with the turn's summed message time.
  samples: { at: number; tokens: Tokens; genMs: number | null }[];
  costs: { at: number; costUsd: number }[];  // one per result line
  costUsd: number;              // sum of result.total_cost_usd (an estimate)
  genMs: number;                // summed generation time of the calls above that have one
  genOutput: number;            // output tokens of exactly those calls
  contextTokens: number | null; // input size of the last model call
  context: ClaudeContextParse;  // context window diagnostics, see above
  lastText: string;             // text of the last assistant message
  stoppedWithQuestion: boolean; // the last message ends with "?"
  failed: boolean;
  lastError: string | null;
  sessionId: string | null;
  model: string | null;
  firstMessage: string;         // first user message, for the session list
  userMessages: number;
  rateLimit: RateWindows | null;
  lastAt: number | null;
}

export type ToolPhase = "tool" | "waiting_builders" | "reviewing" | "merging";

const TITLE_MAX = 160;
const TOOL_TITLE_MAX = 120;
const OUTPUT_TAIL_LINES = 40; // tool output, per the Action contract
const FIRST_MESSAGE_MAX = 80;
// A guard for a call whose completion line never arrived in this file: one
// model call cannot run longer than this.
const GEN_MAX_MS = 120_000;

const FOREMAN_PREFIX = /^mcp__foreman__/i;

// Foreman MCP tools and the Action kind each one means. Everything else
// starts as a generic tool.
const FOREMAN_KINDS: Record<string, ActionKind> = {
  wait_any: "tool",
  result: "review",
  diff: "review",
  merge: "merge",
  delegate: "spec",
  delegate_batch: "spec",
  answer: "answer",
  reply: "reply",
  note: "note",
  stop: "stop",
  discard: "discard",
};

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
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

// The manager's receive times for one thinking block: content_block_start to
// content_block_stop, in epoch ms.
interface ThoughtSpan {
  start: number;
  end: number;
}

// A thinking block kept per message id and block index, so a timing that
// arrives on a later line of the same message can fill in its row.
interface ThoughtBlock {
  id: string;   // Action id
  at: number;   // the line that carried the block
  text: string; // the summary, which may be empty
}

// One API message as its assistant lines describe it: every line repeats the
// same usage, and the usage of a split message is the message_start
// placeholder, so only its timing is taken from here.
interface MessageState {
  first: number | null;  // tFirst: the first streamed delta of the message
  last: number;          // receive time of its newest line
  out: number;           // largest usage.output_tokens seen on its lines
  input: number;
  cacheRead: number;
  cacheWrite: number;
  complete: boolean;     // one of its lines carried a stop_reason
}

// What identifies a content block within its message when the same block can
// appear on more than one line: a tool call has its id, and any other block is
// identified by its position in the message (see BlockSlot), because its body
// may grow while it streams.
function blockKey(block: Rec): string {
  const type = str(block.type);
  const id = str(block.id);
  return id ? `${type}:${id}` : type;
}

// The body of a block that has one: the text of a text block or the summary of
// a thinking block. A tool call's input grows too, but its id is enough.
function blockBody(block: Rec): string {
  const type = str(block.type);
  if (type === "text") return str(block.text);
  if (type === "thinking") return str(block.thinking) || str(block.text);
  return "";
}

// One content block of a message, at its position in the whole message. A split
// message (one content block per assistant line, same message id) adds its
// blocks in order, and a block that grows across lines (a partial snapshot)
// keeps its slot: the later line's body wins.
interface BlockSlot {
  key: string;  // blockKey
  body: string; // blockBody
}

// True when the next body continues the previous one: an unchanged block, or a
// partial snapshot that has streamed more text. Two empty bodies are two blocks
// (a message can hold two thoughts), so that is not a continuation.
function continues(before: string, after: string): boolean {
  if (before === "" && after === "") return false;
  return after === before || after.startsWith(before);
}

// Merge a `thinkingTimes` array into the times already known for its message.
function mergeSpans(value: unknown, into: Map<number, ThoughtSpan>): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (!isRec(entry)) continue;
    const index = entry.index;
    const start = entry.start;
    const end = entry.end;
    if (typeof index !== "number" || typeof start !== "number" || typeof end !== "number") continue;
    if (!Number.isFinite(index) || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end < start) continue;
    into.set(index, { start, end });
  }
}

// Action.title is one line by contract.
function firstLine(s: string, max = TITLE_MAX): string {
  for (const line of s.split("\n")) {
    const t = line.trim();
    if (t) return clip(t, max);
  }
  return "";
}

// The informative end of a tool result, never more than 40 lines.
function tailLines(s: string, n = OUTPUT_TAIL_LINES): string {
  const lines = s.replace(/\n$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

// "mcp__foreman__wait_any" -> "wait_any"; any other tool keeps its name.
function bareName(tool: string): string {
  return tool.replace(FOREMAN_PREFIX, "");
}

function isForemanTool(tool: string): boolean {
  return FOREMAN_PREFIX.test(tool);
}

function pathOf(input: Rec): string {
  return str(input.file_path) || str(input.path);
}

// The task ids a foreman tool call names, flattened.
function taskIdsOf(input: Rec): string[] {
  const ids: string[] = [];
  const one = str(input.task_id) || str(input.task);
  if (one) ids.push(one);
  const list = input.task_ids ?? input.tasks;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === "string") ids.push(item);
      else if (isRec(item) && str(item.id)) ids.push(str(item.id));
    }
  }
  return ids;
}

function shortInput(input: Rec): string {
  for (const key of ["command", "description", "query", "pattern", "prompt", "text", "title", "name"]) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) return clip(v.trim().split("\n")[0].trim(), TOOL_TITLE_MAX);
  }
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.trim()) return clip(v.trim().split("\n")[0].trim(), TOOL_TITLE_MAX);
    if (typeof v === "number") return String(v);
  }
  return "";
}

interface ToolBits {
  kind: ActionKind;
  title: string;
}

// Tool name and input -> the Action kind and its one-line title.
function classifyTool(tool: string, input: Rec): ToolBits {
  const foreman = isForemanTool(tool);
  const name = foreman ? bareName(tool) : tool;
  const lower = name.toLowerCase();
  const tasks = taskIdsOf(input);

  if (foreman) {
    const kind = FOREMAN_KINDS[lower] ?? "tool";
    let title: string;
    switch (lower) {
      case "wait_any":
        title = "waiting for builders";
        break;
      case "result":
      case "diff":
        title = tasks.length ? `review ${tasks[0]}` : "review";
        break;
      case "merge":
        title = tasks.length ? `merge ${tasks.join(", ")}` : "merge";
        break;
      case "delegate":
      case "delegate_batch": {
        const n = Math.max(tasks.length, Array.isArray(input.tasks) ? input.tasks.length : 0, 1);
        title = `delegate ${n} task${n === 1 ? "" : "s"}`;
        break;
      }
      case "answer":
      case "reply":
      case "note":
      case "stop":
      case "discard":
        title = tasks.length ? `${lower} ${tasks[0]}` : lower;
        break;
      default: {
        const extra = shortInput(input);
        title = clip(extra ? `${name} ${extra}` : name, TOOL_TITLE_MAX);
      }
    }
    // wait_any and review carry no task of their own; the rest name theirs.
    return { kind, title };
  }

  switch (lower) {
    case "bash":
    case "bashoutput":
    case "killshell": {
      const command = str(input.command);
      return { kind: "command", title: command ? firstLine(command) : name };
    }
    case "read":
      return { kind: "read", title: pathOf(input) || name };
    case "grep":
    case "glob": {
      const pattern = str(input.pattern);
      const where = pathOf(input);
      const target = pattern && where ? `${pattern} in ${where}` : pattern || where;
      return { kind: "search", title: clip(target || name, TITLE_MAX) };
    }
    case "websearch":
      return { kind: "web", title: clip(str(input.query) || name, TITLE_MAX) };
    case "webfetch":
      return { kind: "web", title: clip(str(input.url) || name, TITLE_MAX) };
    default: {
      const extra = shortInput(input);
      return { kind: "tool", title: clip(extra ? `${name} ${extra}` : name, TOOL_TITLE_MAX) };
    }
  }
}

// The phase an Opus session is in while this tool runs.
export function phaseFor(toolName: string): ToolPhase {
  const name = bareName(toolName).toLowerCase();
  if (name === "wait_any") return "waiting_builders";
  if (name === "result" || name === "diff") return "reviewing";
  if (name === "merge") return "merging";
  return "tool";
}

export interface StreamEventInfo {
  kind: "start" | "stop" | "delta" | "block_start" | "block_stop" | "usage";
  text?: string;      // present for a text delta
  index?: number;     // content block index of a block_start / block_stop
  blockType?: string; // block type of a block_start ("thinking", "text", "tool_use")
  blockName?: string; // tool name of a tool_use block_start
  inputBytes?: number; // input_json_delta: chars of the tool input streamed so far
  messageId?: string; // message_start: the id of the message being generated
  usage?: Rec;        // message_delta: the message's usage so far (final at its end)
}

// A `stream_event` line, reduced to what streaming needs: when the model
// starts a message, its id and usage, the edges of each content block (the
// manager times thinking blocks and tool input from them), any content delta
// (text, thinking or tool input: the first of them is when generation began),
// and the end of the message.
export function streamEventInfo(line: unknown): StreamEventInfo | null {
  if (!isRec(line) || line.type !== "stream_event") return null;
  const event = isRec(line.event) ? line.event : null;
  if (!event) return null;
  const index = typeof event.index === "number" && Number.isFinite(event.index) ? event.index : undefined;
  switch (event.type) {
    case "message_start": {
      const message = isRec(event.message) ? event.message : null;
      const messageId = message ? str(message.id) : "";
      return messageId ? { kind: "start", messageId } : { kind: "start" };
    }
    case "message_stop":
      return { kind: "stop" };
    case "message_delta": {
      const usage = isRec(event.usage) ? event.usage : null;
      return usage ? { kind: "usage", usage } : null;
    }
    case "content_block_start": {
      const block = isRec(event.content_block) ? event.content_block : null;
      const info: StreamEventInfo = { kind: "block_start", index, blockType: block ? str(block.type) : undefined };
      if (block && str(block.type) === "tool_use") info.blockName = str(block.name);
      return info;
    }
    case "content_block_stop":
      return { kind: "block_stop", index };
    case "content_block_delta": {
      const delta = isRec(event.delta) ? event.delta : null;
      if (!delta) return null;
      if (delta.type === "text_delta") {
        const text = str(delta.text);
        return text ? { kind: "delta", text } : { kind: "delta" };
      }
      if (delta.type === "input_json_delta") {
        return { kind: "delta", inputBytes: str(delta.partial_json).length };
      }
      return { kind: "delta" };
    }
    default:
      return null;
  }
}

// The text inside a tool_result block: a string or an array of text blocks.
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (isRec(block) && block.type === "text") parts.push(str(block.text));
  }
  return parts.join("\n");
}

export function parseClaude(raw: string, options: ClaudeParseOptions): ClaudeParse {
  const atFor = options.atFor ?? ((): number => Date.now());
  const prefix = `opus:${options.session}:`;

  const tokens: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const samples: ClaudeParse["samples"] = [];
  const costs: { at: number; costUsd: number }[] = [];
  const byId = new Map<string, Action>();
  const order: string[] = [];
  const toolActions = new Map<string, string>(); // tool_use id -> Action id
  const counted = new Set<string>();             // assistant message ids already in tokens
  // Split assistant lines: one message written as several lines, one content
  // block per line. Per message id: its blocks in order, its thinking times by
  // block index, and its thinking blocks waiting for a timing.
  const messageBlocks = new Map<string, BlockSlot[]>();
  const messageSpans = new Map<string, Map<number, ThoughtSpan>>();
  const messageThoughts = new Map<string, Map<number, ThoughtBlock>>();
  // Per message id: what its lines say (tFirst, the last line's time, the
  // repeated usage) and the exact usage the manager recorded at its end.
  const messages = new Map<string, MessageState>();
  const exactUsage = new Map<string, Tokens>();
  // The message whose lines are still arriving, and the generation time of the
  // messages the current turn did not count (for its result line).
  let pendingMessage: string | null = null;
  let turnGenMs = 0;

  const blocksOf = (id: string): BlockSlot[] => {
    let blocks = messageBlocks.get(id);
    if (!blocks) {
      blocks = [];
      messageBlocks.set(id, blocks);
    }
    return blocks;
  };
  const spansOf = (id: string): Map<number, ThoughtSpan> => {
    let spans = messageSpans.get(id);
    if (!spans) {
      spans = new Map();
      messageSpans.set(id, spans);
    }
    return spans;
  };
  const thoughtsOf = (id: string): Map<number, ThoughtBlock> => {
    let thoughts = messageThoughts.get(id);
    if (!thoughts) {
      thoughts = new Map();
      messageThoughts.set(id, thoughts);
    }
    return thoughts;
  };
  const messageOf = (id: string): MessageState => {
    let state = messages.get(id);
    if (!state) {
      state = { first: null, last: 0, out: 0, input: 0, cacheRead: 0, cacheWrite: 0, complete: false };
      messages.set(id, state);
    }
    return state;
  };

  let costUsd = 0;
  let genMs = 0;
  let genOutput = 0;
  let contextTokens: number | null = null;
  let lastText = "";
  let failed = false;
  let lastError: string | null = null;
  let sessionId: string | null = null;
  let model: string | null = null;
  let firstMessage = "";
  let userMessages = 0;
  let rateLimit: RateWindows | null = null;
  let lastAt: number | null = null;
  // Whether the turn so far had a message whose usage was counted (its exact
  // `message_usage` record, or a complete line with a stop_reason). A turn
  // without one (a split message, or only a partial snapshot) is counted from
  // its result line instead, so no token is ever counted twice.
  let completeInTurn = false;

  // Context diagnostics. The current process starts at the last init line, so
  // its first complete call is the startup cost of that process.
  const context: ClaudeContextParse = {
    used: null,
    startupTokens: null,
    contextWindow: null,
    compactions: 0,
    lastCompactAt: null,
    skills: [],
    mcpServers: [],
    toolCount: 0,
  };
  let awaitingFirstCall = false;
  const measure = (used: number): void => {
    context.used = used;
    if (awaitingFirstCall) {
      context.startupTokens = used;
      awaitingFirstCall = false;
    }
  };

  // Count one message once its lines are in: its tokens from the exact usage
  // the manager recorded (or from a line that carried a stop_reason), and its
  // generation time from tFirst to the last line. A split message with neither
  // only lends its generation time to the turn's result line.
  const countCall = (at: number, usage: Tokens, generation: number | null): void => {
    const call: Tokens = { ...usage, reasoning: 0 };
    tokens.input += call.input;
    tokens.output += call.output;
    tokens.cacheRead += call.cacheRead;
    tokens.cacheWrite += call.cacheWrite;
    samples.push({ at, tokens: call, genMs: generation });
    if (generation !== null) {
      genMs += generation;
      genOutput += call.output;
    }
    contextTokens = call.input + call.cacheRead + call.cacheWrite;
    measure(contextTokens);
  };
  const flushMessage = (): void => {
    const id = pendingMessage;
    pendingMessage = null;
    if (id === null || counted.has(id)) return;
    const state = messages.get(id);
    if (!state) return;
    const generation =
      state.first !== null && state.last > state.first ? Math.min(state.last - state.first, GEN_MAX_MS) : null;
    const exact = exactUsage.get(id);
    if (exact) {
      counted.add(id);
      completeInTurn = true;
      // The record's output count is the real one; its input and cache fields
      // are taken from it too, but a record that omits them (or a line that
      // carries more) wins by value, because the lines' input size is exact.
      countCall(
        state.last,
        {
          input: Math.max(exact.input, state.input),
          output: exact.output,
          reasoning: 0,
          cacheRead: Math.max(exact.cacheRead, state.cacheRead),
          cacheWrite: Math.max(exact.cacheWrite, state.cacheWrite),
        },
        generation,
      );
      return;
    }
    if (state.complete) {
      counted.add(id);
      completeInTurn = true;
      countCall(
        state.last,
        {
          input: state.input,
          output: state.out,
          reasoning: 0,
          cacheRead: state.cacheRead,
          cacheWrite: state.cacheWrite,
        },
        generation,
      );
      return;
    }
    // The repeated usage of a split message is the message_start placeholder:
    // its tokens come from the turn's result line, which is counted with this
    // generation time as its speed.
    if (generation !== null) turnGenMs += generation;
  };

  // One Action per id: the same tool call and the same block arrive again as
  // they change. The first timestamp wins, the last content wins.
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
      continue; // not a stream line (a CLI warning, a half-written line)
    }
    if (!isRec(parsed)) continue;

    const at =
      toMs(parsed.t) ?? toMs(parsed.timestamp) ?? toMs(parsed.created_at) ?? atFor(index);
    if (lastAt === null || at > lastAt) lastAt = at;

    const type = str(parsed.type);
    if (type === "message_usage") {
      // The manager's record of one message's final usage, from the
      // message_delta event: the exact output count of a message whose
      // assistant lines only carry the placeholder. It is written at the end of
      // the message, so the message is complete now.
      const id = str(parsed.id);
      const usage = isRec(parsed.usage) ? parsed.usage : null;
      if (id && usage && num(usage.output_tokens) > (exactUsage.get(id)?.output ?? -1)) {
        exactUsage.set(id, {
          input: num(usage.input_tokens),
          output: num(usage.output_tokens),
          reasoning: 0,
          cacheRead: num(usage.cache_read_input_tokens),
          cacheWrite: num(usage.cache_creation_input_tokens),
        });
      }
      flushMessage();
      continue;
    }
    // A message's lines can have a tool result between them (several parallel
    // tool calls answer one message), so a user line does not end one. The
    // manager's message_usage record, a new message, a result line or a new
    // process do.
    if (type !== "assistant" && type !== "user" && type !== "rate_limit_event" && type !== "stream_event") flushMessage();

    if (type === "system") {
      if (parsed.subtype === "init") {
        if (str(parsed.session_id)) sessionId = str(parsed.session_id);
        if (str(parsed.model)) model = str(parsed.model);
        context.skills = Array.isArray(parsed.skills) ? parsed.skills.filter((s): s is string => typeof s === "string") : [];
        const servers = Array.isArray(parsed.mcp_servers) ? parsed.mcp_servers : [];
        context.mcpServers = servers
          .filter((s): s is Rec => isRec(s) && (s.status === undefined || s.status === "connected"))
          .map((s) => str(s.name))
          .filter(Boolean);
        context.toolCount = Array.isArray(parsed.tools) ? parsed.tools.length : 0;
        // A new process: the next complete call is its startup cost.
        awaitingFirstCall = true;
        context.startupTokens = null;
      } else if (parsed.subtype === "compact_boundary") {
        context.compactions += 1;
        context.lastCompactAt = at;
      }
      continue;
    }

    if (type === "assistant") {
      const message = isRec(parsed.message) ? parsed.message : {};
      const messageId = str(message.id) || str(parsed.uuid) || `msg:${index}`;
      // A different message means the previous one's lines are all in: count it
      // before this line's own state is collected.
      if (pendingMessage !== null && pendingMessage !== messageId) flushMessage();
      pendingMessage = messageId;
      const usage = isRec(message.usage) ? message.usage : {};
      const usageIn = num(usage.input_tokens);
      const usageOut = num(usage.output_tokens);
      const cacheRead = num(usage.cache_read_input_tokens);
      const cacheWrite = num(usage.cache_creation_input_tokens);
      // One message per id: its usage is repeated on every line, and the output
      // count on a split message is a placeholder. Keep the largest of each,
      // the first tFirst and the newest receive time.
      const state = messageOf(messageId);
      if (usageOut > state.out) state.out = usageOut;
      if (usageIn > state.input) state.input = usageIn;
      if (cacheRead > state.cacheRead) state.cacheRead = cacheRead;
      if (cacheWrite > state.cacheWrite) state.cacheWrite = cacheWrite;
      if (str(message.stop_reason) !== "") state.complete = true;
      // A line without tFirst (an older run) leaves the message unmeasured,
      // because tStart would count prompt reading as generation.
      const first = toMs(parsed.tFirst);
      if (first !== null && (state.first === null || first < state.first)) state.first = first;
      if (at > state.last) state.last = at;
      if (str(message.model)) model = str(message.model);

      const content = Array.isArray(message.content) ? message.content : [];
      // The blocks of this line come after those the earlier lines of the same
      // message already wrote, unless the line repeats a block it wrote before
      // (a replay, or a growing snapshot). The thinking times are collected per
      // message id, because they may arrive on a line of their own.
      const seen = blocksOf(messageId);
      const spans = spansOf(messageId);
      const thoughts = thoughtsOf(messageId);
      mergeSpans(parsed.thinkingTimes, spans);
      const texts: string[] = [];
      for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
        const block = content[blockIndex];
        if (!isRec(block)) continue;
        const blockType = str(block.type);
        const key = blockKey(block);
        const body = blockBody(block);
        const previous = blockIndex < seen.length ? seen[blockIndex] : undefined;
        // A tool call repeats when the same block (its id) is written again; any
        // other block repeats only when its body continues. Two thoughts of one
        // message are two blocks, even though both are "thinking".
        const repeat =
          previous !== undefined &&
          previous.key === key &&
          (blockType === "tool_use" || continues(previous.body, body));
        const position = repeat ? blockIndex : seen.length;
        if (repeat && previous) previous.body = body;
        else seen.push({ key, body });
        const blockId = str(block.id) || `${messageId}:${position}`;
        const id = `${prefix}${blockId}`;

        if (blockType === "text") {
          const text = str(block.text);
          if (!text.trim()) continue;
          texts.push(text);
          // The row reads the first line as its title; the whole block is the
          // body, so the pane can render it as markdown.
          const action: Action = {
            id,
            at,
            project: options.project,
            actor: "opus",
            kind: "message",
            title: firstLine(text),
            output: text,
            status: "ok",
          };
          put(action);
          continue;
        }

        if (blockType === "thinking") {
          const text = str(block.thinking) || str(block.text);
          const span = spans.get(position);
          const duration = span === undefined ? undefined : Math.max(0, span.end - span.start);
          // Remembered so a timing written on a later line still lands on this
          // row, and can create the row when the block had no text either.
          thoughts.set(position, { id, at, text });
          // An old line has neither text nor a timing: nothing to show.
          if (!text.trim() && duration === undefined) continue;
          const action: Action = {
            id,
            at,
            project: options.project,
            actor: "opus",
            kind: "thinking",
            title: firstLine(text) || "thinking",
            status: "ok",
          };
          // The full summary is the expandable body; the row reads it as
          // "Thought for 7s" whenever a duration is known.
          if (duration !== undefined) action.durationMs = duration;
          if (text.trim()) action.output = text;
          put(action);
          continue;
        }

        if (blockType === "tool_use") {
          const tool = str(block.name);
          if (!tool) continue;
          const input = isRec(block.input) ? block.input : {};
          const bits = classifyTool(tool, input);
          const action: Action = {
            id,
            at,
            project: options.project,
            actor: "opus",
            kind: bits.kind,
            title: bits.title,
            status: "running",
          };
          const task = taskIdsOf(input)[0];
          if (task) action.task = task;
          const toolUseId = str(block.id);
          if (toolUseId) toolActions.set(toolUseId, id);
          put(action);
        }
      }
      // A timing on this line may belong to a thought written on an earlier
      // line of the same message: that row gets its duration now, live.
      for (const [position, span] of spans) {
        const thought = thoughts.get(position);
        if (!thought) continue;
        const duration = Math.max(0, span.end - span.start);
        const prev = byId.get(thought.id);
        if (prev) {
          if (prev.durationMs !== duration) byId.set(thought.id, { ...prev, durationMs: duration });
          continue;
        }
        // The block had neither text nor a timing when it arrived; with the
        // timing known it earns its row.
        const action: Action = {
          id: thought.id,
          at: thought.at,
          project: options.project,
          actor: "opus",
          kind: "thinking",
          title: firstLine(thought.text) || "thinking",
          status: "ok",
          durationMs: duration,
        };
        if (thought.text.trim()) action.output = thought.text;
        put(action);
      }
      // The last assistant message of a turn is what the turn ends with.
      lastText = texts.join("\n\n");
      continue;
    }

    if (type === "user") {
      const message = isRec(parsed.message) ? parsed.message : {};
      const content = message.content;
      // A plain-text user line is the manager's own record of what you sent.
      // Its attachment names ride along in `attachments`, one name per line in
      // the Action's output: the Opus pane turns them into chips.
      if (typeof content === "string") {
        const text = content;
        if (!text.trim()) continue;
        userMessages += 1;
        if (!firstMessage) firstMessage = clip(firstLine(text, FIRST_MESSAGE_MAX), FIRST_MESSAGE_MAX);
        const action: Action = {
          id: `${prefix}user:${userMessages}`,
          at,
          project: options.project,
          actor: "you",
          kind: "message",
          title: firstLine(text),
          status: "ok",
        };
        const names = Array.isArray(parsed.attachments)
          ? parsed.attachments.map((name) => str(name).trim()).filter(Boolean)
          : [];
        if (names.length > 0) action.output = names.join("\n");
        put(action);
        continue;
      }
      // An array of text blocks is the CLI echoing the prompt; already above.
      for (const block of Array.isArray(content) ? content : []) {
        if (!isRec(block) || block.type !== "tool_result") continue;
        const toolUseId = str(block.tool_use_id);
        const actionId = toolActions.get(toolUseId);
        if (!actionId) continue;
        const prev = byId.get(actionId);
        if (!prev) continue;
        const next: Action = {
          ...prev,
          status: block.is_error === true ? "error" : "ok",
        };
        const text = resultText(block.content);
        if (text.trim()) next.output = tailLines(text);
        if (at > prev.at) next.durationMs = at - prev.at;
        byId.set(actionId, next);
      }
      continue;
    }

    if (type === "stream_event") {
      // The deltas themselves are already in the turn's assistant line; only
      // the manager uses them live (it stamps tFirst from them, and the
      // message_delta usage becomes the message_usage record below).
      continue;
    }

    if (type === "rate_limit_event") {
      const limit = isRec(parsed.rate_limit_info) ? parsed.rate_limit_info : null;
      const windows = limit && isRec(limit.unifiedWindows) ? limit.unifiedWindows : null;
      if (!windows) continue;
      const five = isRec(windows.five_hour) ? windows.five_hour : null;
      const seven = isRec(windows.seven_day) ? windows.seven_day : null;
      const next: RateWindows = {};
      if (five) next.fiveHour = { utilization: num(five.utilization), resetsAt: num(five.resetsAt) * 1000 };
      if (seven) next.sevenDay = { utilization: num(seven.utilization), resetsAt: num(seven.resetsAt) * 1000 };
      if (next.fiveHour || next.sevenDay) rateLimit = next;
      continue;
    }

    if (type === "result") {
      costUsd += num(parsed.total_cost_usd);
      costs.push({ at, costUsd: num(parsed.total_cost_usd) });
      // The result line names the real context window per model; the manager
      // uses it instead of its own table.
      const byModel = isRec(parsed.modelUsage) ? parsed.modelUsage : null;
      if (byModel) {
        const entries = Object.entries(byModel).filter((entry): entry is [string, Rec] => isRec(entry[1]));
        const chosen = entries.find(([name]) => name === model) ?? entries[0];
        const window = chosen ? num(chosen[1].contextWindow) : 0;
        if (window > 0) context.contextWindow = window;
      }
      // No message of this turn had a usage of its own (a split message, or
      // only a partial snapshot): the result line carries the turn's real
      // usage, and the turn's summed generation time is its speed. Keep
      // `context` the input size of that last call.
      if (!completeInTurn) {
        const usage = isRec(parsed.usage) ? parsed.usage : null;
        const details = usage && isRec(usage.output_tokens_details) ? usage.output_tokens_details : null;
        const turn: Tokens = {
          input: num(usage?.input_tokens),
          output: num(usage?.output_tokens),
          reasoning: details ? num(details.thinking_tokens) : 0,
          cacheRead: num(usage?.cache_read_input_tokens),
          cacheWrite: num(usage?.cache_creation_input_tokens),
        };
        if (turn.input || turn.output || turn.cacheRead || turn.cacheWrite) {
          tokens.input += turn.input;
          tokens.output += turn.output;
          tokens.reasoning += turn.reasoning;
          tokens.cacheRead += turn.cacheRead;
          tokens.cacheWrite += turn.cacheWrite;
          const generation = turnGenMs > 0 ? turnGenMs : null;
          samples.push({ at, tokens: turn, genMs: generation });
          if (generation !== null) {
            genMs += generation;
            genOutput += turn.output;
          }
          contextTokens = turn.input + turn.cacheRead + turn.cacheWrite;
          measure(contextTokens);
        }
      }
      completeInTurn = false;
      turnGenMs = 0;
      const text = str(parsed.result);
      if (parsed.is_error === true || (str(parsed.subtype) && parsed.subtype !== "success")) {
        failed = true;
        lastError = firstLine(text) || firstLine(str(parsed.subtype)) || "the turn failed";
        const action: Action = {
          id: `${prefix}result:${index}`,
          at,
          project: options.project,
          actor: "opus",
          kind: "error",
          title: lastError,
          status: "error",
        };
        put(action);
      }
      continue;
    }

    if (type === "error") {
      failed = true;
      const err = isRec(parsed.error) ? parsed.error : {};
      lastError = firstLine(str(err.message) || str(parsed.message)) || "the turn failed";
      const action: Action = {
        id: `${prefix}error:${index}`,
        at,
        project: options.project,
        actor: "opus",
        kind: "error",
        title: lastError,
        status: "error",
      };
      put(action);
      continue;
    }

    if (type === "opus_permission") {
      // Written by the manager when a permission request is answered, so the
      // decision stays in the session history.
      const tool = str(parsed.tool) || "tool";
      const allow = parsed.allow === true;
      put({
        id: `${prefix}permission:${str(parsed.request_id) || index}`,
        at,
        project: options.project,
        actor: "opus",
        kind: "permission",
        title: `${allow ? "allowed" : "denied"} ${tool}`,
        status: allow ? "ok" : "error",
      });
    }
  }

  // The last message's lines are all in too.
  flushMessage();

  const actions = order
    .map((id) => byId.get(id))
    .filter((a): a is Action => a !== undefined)
    .sort((a, b) => a.at - b.at);

  return {
    actions,
    tokens,
    samples,
    costs,
    costUsd,
    genMs,
    genOutput,
    contextTokens,
    context,
    lastText,
    stoppedWithQuestion: lastText.trim().endsWith("?"),
    failed,
    lastError,
    sessionId,
    model,
    firstMessage,
    userMessages,
    rateLimit,
    lastAt,
  };
}

// The phase a turn leaves the session in: a question mark means Opus is
// asking you something.
export function phaseAfterTurn(lastText: string): OpusPhase {
  return lastText.trim().endsWith("?") ? "asking_you" : "idle";
}

// True generation speed for one Opus session, the same meaning as for the
// builders: output tokens over the time the model was emitting them.
//
// A call's generation time is tFirst (its first streamed delta) to the line
// that carries the finished message, so prompt reading, tool runs and the
// waits between calls are outside it. Only calls that recorded tFirst count;
// an older session file has none and reports null instead of a number that
// would mean something else. The average needs at least a second of generation
// time to be worth showing; the recent rate is the same ratio over the calls
// that finished in the last minute.
export function speedOf(parse: ClaudeParse, now: number): Speed {
  const avgTokPerSec = parse.genMs >= 1000 ? parse.genOutput / (parse.genMs / 1000) : null;
  const recent = parse.samples.filter(
    (sample) => sample.at > now - 60_000 && sample.genMs !== null && sample.genMs > 0,
  );
  const recentMs = recent.reduce((n, sample) => n + (sample.genMs ?? 0), 0);
  const recentTokPerSec =
    recent.length && recentMs > 0
      ? recent.reduce((n, sample) => n + sample.tokens.output, 0) / (recentMs / 1000)
      : null;
  return { avgTokPerSec, recentTokPerSec };
}