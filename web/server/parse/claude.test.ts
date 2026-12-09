// The Claude Code stream parser, on lines shaped like the recorded ones in
// docs/opus-headless.md. No process and no file is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Action } from "../../shared/types.ts";
import { phaseAfterTurn, phaseFor, parseClaude, speedOf, streamEventInfo } from "./claude.ts";
import type { ClaudeParse } from "./claude.ts";

const ctx = { project: "p1", session: "s1" };

function stream(lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
}

function parse(lines: unknown[]) {
  return parseClaude(stream(lines), ctx);
}

function find(actions: Action[], kind: string): Action {
  const action = actions.find((a) => a.kind === kind);
  assert.ok(action, `an action of kind ${kind}`);
  return action;
}

const init = {
  type: "system",
  subtype: "init",
  session_id: "bea6d833-6658-4995-b52a-19967523ac3d",
  model: "claude-opus-5-5",
  tools: ["Bash", "Read"],
  t: 1000,
};

const assistant = {
  type: "assistant",
  t: 2000,
  message: {
    id: "msg_011",
    model: "claude-opus-5-5",
    role: "assistant",
    content: [
      { type: "text", text: "Reading the tree.\nThen I will report." },
      { type: "thinking", thinking: "The project is small." },
      { type: "tool_use", id: "toolu_git", name: "Bash", input: { command: "git status --short" } },
    ],
    usage: {
      input_tokens: 2,
      output_tokens: 12,
      cache_read_input_tokens: 19606,
      cache_creation_input_tokens: 19074,
    },
    // A complete message, as the CLI sends it. Partial messages (streaming
    // snapshots) have no stop_reason; their usage is a placeholder.
    stop_reason: "tool_use",
  },
};

const toolResult = {
  type: "user",
  t: 2500,
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_git", content: " M web/server/opus.ts", is_error: false }],
  },
};

const rateLimit = {
  type: "rate_limit_event",
  t: 2600,
  rate_limit_info: {
    status: "allowed",
    unifiedWindows: {
      five_hour: { utilization: 0.04, resetsAt: 1796764800 },
      seven_day: { utilization: 0.24, resetsAt: 1796821200 },
    },
  },
};

const result = {
  type: "result",
  subtype: "success",
  is_error: false,
  t: 3000,
  session_id: "bea6d833-6658-4995-b52a-19967523ac3d",
  result: "Read the status.",
  total_cost_usd: 0.1566412,
  usage: { input_tokens: 2, output_tokens: 6, cache_read_input_tokens: 19606, cache_creation_input_tokens: 19074 },
};

test("the init line names the session and the model", () => {
  const p = parse([init]);
  assert.equal(p.sessionId, "bea6d833-6658-4995-b52a-19967523ac3d");
  assert.equal(p.model, "claude-opus-5-5");
  assert.equal(p.actions.length, 0);
});

test("an assistant message becomes text, thinking and tool actions", () => {
  const p = parse([init, assistant]);
  assert.equal(p.actions.length, 3);

  const message = p.actions[0];
  assert.equal(message.id, "opus:s1:msg_011:0");
  assert.equal(message.actor, "opus");
  assert.equal(message.kind, "message");
  assert.equal(message.title, "Reading the tree.");
  // The title is a label; the body is the whole block, so the pane can render
  // the first line too.
  assert.equal(message.output, "Reading the tree.\nThen I will report.");
  assert.equal(message.status, "ok");
  assert.equal(message.at, 2000);

  const thinking = p.actions[1];
  assert.equal(thinking.id, "opus:s1:msg_011:1");
  assert.equal(thinking.kind, "thinking");
  assert.equal(thinking.title, "The project is small.");
  assert.equal(thinking.output, "The project is small.");
  // No thinkingTimes on this line: an old line has no duration.
  assert.equal(thinking.durationMs, undefined);

  // A tool_use block with an id uses that id.
  const command = p.actions[2];
  assert.equal(command.id, "opus:s1:toolu_git");
  assert.equal(command.kind, "command");
  assert.equal(command.title, "git status --short");
  assert.equal(command.status, "running");
});

test("thinking times on the assistant line give the thought its duration", () => {
  const timed = { ...assistant, thinkingTimes: [{ index: 1, start: 9000, end: 16000 }] };
  const thinking = find(parse([init, timed]).actions, "thinking");
  assert.equal(thinking.durationMs, 7000);
  assert.equal(thinking.output, "The project is small.");
});

// claude 2.1.330 writes one API message as several assistant lines with the
// same message id, one content block per line and stop_reason null on each.
// The thinking times usually arrive on a later line than the thinking block.
const splitId = "msg_011Chq4WWUCDGVNXRMZuTfqh";

const splitThinking = {
  type: "assistant",
  t: 1796769536034,
  tStart: 1796769532500,
  tFirst: 1796769533000,
  message: {
    id: splitId,
    model: "claude-opus-5-5",
    type: "message",
    role: "assistant",
    content: [{ type: "thinking", thinking: "I'm weighing whether a quick shell count is fine here.", signature: "sig" }],
    stop_reason: null,
    usage: { input_tokens: 2, output_tokens: 90, cache_read_input_tokens: 5785, cache_creation_input_tokens: 13322 },
  },
  thinking_duration_ms: 2254,
};

const splitTool = {
  type: "assistant",
  t: 1796769536515,
  message: {
    id: splitId,
    model: "claude-opus-5-5",
    type: "message",
    role: "assistant",
    content: [
      { type: "tool_use", id: "toolu_017", name: "Bash", input: { command: "find . -maxdepth 1 -type f | wc -l" } },
    ],
    stop_reason: null,
    usage: { input_tokens: 2, output_tokens: 120, cache_read_input_tokens: 5785, cache_creation_input_tokens: 13322 },
  },
  thinkingTimes: [{ index: 0, start: 1796769533778, end: 1796769536035 }],
};

test("a split assistant message times its thought from the later line", () => {
  const p = parse([init, splitThinking, splitTool]);
  const thinking = find(p.actions, "thinking");
  // The block index is its position in the whole message, not on its line.
  assert.equal(thinking.id, `opus:s1:${splitId}:0`);
  assert.equal(thinking.durationMs, 2257);
  assert.equal(thinking.output, "I'm weighing whether a quick shell count is fine here.");
  assert.equal(thinking.at, 1796769536034);
  // The tool block is the second block of the message.
  const command = find(p.actions, "command");
  assert.equal(command.id, "opus:s1:toolu_017");
  assert.equal(command.title, "find . -maxdepth 1 -type f | wc -l");
});

test("a thought gains its duration when the timing line arrives", () => {
  // The thinking line alone has no timing: the row shows without a duration,
  // and the later line of the same message fills it in.
  const alone = parse([init, splitThinking]);
  const first = find(alone.actions, "thinking");
  assert.equal(first.durationMs, undefined);
  assert.equal(first.output, "I'm weighing whether a quick shell count is fine here.");

  const later = find(parse([init, splitThinking, splitTool]).actions, "thinking");
  assert.equal(later.durationMs, 2257);
});

test("a thought with no text appears when its timing arrives late", () => {
  const empty = {
    ...splitThinking,
    message: { ...splitThinking.message, content: [{ type: "thinking", thinking: "", signature: "sig" }] },
  };
  assert.equal(parse([init, empty]).actions.length, 0);
  const p = parse([init, empty, splitTool]);
  const thinking = find(p.actions, "thinking");
  assert.equal(thinking.durationMs, 2257);
  assert.equal(thinking.title, "thinking");
  assert.equal(thinking.output, undefined);
});

test("split lines keep the block order of the whole message", () => {
  // thinking, text, tool_use in three lines: the text is block 1 of the
  // message, and a timing of index 1 belongs to the text, not the thought.
  const textLine = {
    type: "assistant",
    t: 1796769536200,
    message: {
      id: splitId,
      content: [{ type: "text", text: "One file, the hidden `.gitignore`." }],
      stop_reason: null,
      usage: { input_tokens: 2, output_tokens: 8 },
    },
  };
  const wrongIndex = { ...splitTool, thinkingTimes: [{ index: 1, start: 1796769533778, end: 1796769536035 }] };
  const p = parse([init, splitThinking, textLine, wrongIndex]);
  const thinking = find(p.actions, "thinking");
  assert.equal(thinking.durationMs, undefined, "index 1 is the text block");
  const message = p.actions.find((a) => a.kind === "message" && a.actor === "opus");
  assert.ok(message);
  assert.equal(message.id, `opus:s1:${splitId}:1`);

  const right = find(parse([init, splitThinking, textLine, splitTool]).actions, "thinking");
  assert.equal(right.durationMs, 2257);
});

test("two thinking blocks of one message both survive the split lines", () => {
  // The real file has messages with two thinking blocks, one per line. Keying a
  // block by its type alone made the second overwrite the first, and a Thought
  // row was lost.
  const secondThought = {
    ...splitThinking,
    t: 1796769536400,
    message: {
      ...splitThinking.message,
      content: [{ type: "thinking", thinking: "Now count the files with a shell command.", signature: "sig2" }],
    },
    thinkingTimes: [{ index: 1, start: 1796769536034, end: 1796769536400 }],
  };
  const p = parse([init, splitThinking, secondThought]);
  const thoughts = p.actions.filter((action) => action.kind === "thinking");
  assert.equal(thoughts.length, 2);
  assert.equal(thoughts[0].output, "I'm weighing whether a quick shell count is fine here.");
  assert.equal(thoughts[1].output, "Now count the files with a shell command.");
  assert.equal(thoughts[0].id, `opus:s1:${splitId}:0`);
  assert.equal(thoughts[1].id, `opus:s1:${splitId}:1`);
  assert.equal(thoughts[1].durationMs, 1796769536400 - 1796769536034);
});

test("a long first line is not lost: the title is a label, the output the block", () => {
  // The old row took its output from the second line on, so the first line lost
  // up to 49 characters mid-sentence.
  const long = "x".repeat(190) + " and the rest of the sentence.";
  const block = {
    type: "assistant",
    t: 2000,
    message: {
      id: "msg_long",
      content: [{ type: "text", text: `${long}\n\nA second paragraph.` }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 120 },
    },
  };
  const action = find(parse([init, block]).actions, "message");
  assert.ok(action.title.length <= 160, `title ${action.title.length}`);
  assert.equal(action.title.endsWith("…"), true);
  assert.equal(action.output, `${long}\n\nA second paragraph.`);
});

test("a text block that grows across lines keeps one row, with its whole text", () => {
  const line = (text: string, at: number) => ({
    type: "assistant",
    t: at,
    message: { id: "msg_grow", content: [{ type: "text", text }], stop_reason: null, usage: {} },
  });
  const p = parse([init, line("Reading the", 2000), line("Reading the tree now.", 2100)]);
  const messages = p.actions.filter((action) => action.kind === "message");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].output, "Reading the tree now.");
});

test("an empty thinking block is kept only when it has a duration", () => {
  const empty = {
    ...assistant,
    message: { ...assistant.message, content: [{ type: "thinking", thinking: "", signature: "sig" }] },
    thinkingTimes: [{ index: 0, start: 1000, end: 4000 }],
  };
  const actions = parse([init, empty]).actions;
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, "thinking");
  assert.equal(actions[0].durationMs, 3000);
  assert.equal(actions[0].output, undefined);
  assert.equal(actions[0].title, "thinking");
});

test("an old thinking block with no text and no time is left out", () => {
  const old = {
    ...assistant,
    message: { ...assistant.message, content: [{ type: "thinking", thinking: "", signature: "sig" }] },
  };
  assert.equal(parse([init, old]).actions.length, 0);
});

test("a tool result closes the action and keeps the tail of its output", () => {
  const p = parse([init, assistant, toolResult]);
  const command = find(p.actions, "command");
  assert.equal(command.status, "ok");
  assert.equal(command.output, " M web/server/opus.ts");
  assert.equal(command.durationMs, 500);
});

test("an error tool result marks the action as an error", () => {
  const failed = {
    ...toolResult,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_git", content: "fatal: not a git repo", is_error: true }],
    },
  };
  const action = find(parse([init, assistant, failed]).actions, "command");
  assert.equal(action.status, "error");
  assert.equal(action.output, "fatal: not a git repo");
});

test("tool output is clipped to the last 40 lines", () => {
  const many = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
  const big = {
    ...toolResult,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_git", content: many }] },
  };
  const action = find(parse([init, assistant, big]).actions, "command");
  assert.ok(action.output);
  const lines = action.output.split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines[0], "line 21");
  assert.equal(lines[39], "line 60");
});

test("tool names map to their action kinds", () => {
  const tool = (id: string, name: string, input: Record<string, unknown>) => ({
    type: "assistant",
    t: 2000,
    message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input }], usage: {} },
  });
  const p = parse([
    init,
    tool("t_read", "Read", { file_path: "web/server/opus.ts" }),
    tool("t_grep", "Grep", { pattern: "projectKey", path: "src" }),
    tool("t_glob", "Glob", { pattern: "**/*.ts" }),
    tool("t_search", "WebSearch", { query: "claude code stream json" }),
    tool("t_fetch", "WebFetch", { url: "https://example.com/doc" }),
    tool("t_wait", "mcp__foreman__wait_any", { tasks: ["t1"] }),
    tool("t_result", "mcp__foreman__result", { task_id: "t1" }),
    tool("t_diff", "mcp__foreman__diff", { task_id: "t2" }),
    tool("t_merge", "mcp__foreman__merge", { task_ids: ["t1", "t2"] }),
    tool("t_delegate", "mcp__foreman__delegate_batch", { tasks: [{}, {}] }),
    tool("t_reply", "mcp__foreman__reply", { task_id: "t3", text: "keep going" }),
    tool("t_unknown", "mcp__foreman__status", { detail: "all" }),
    tool("t_other", "mcp__foreman__answer", { task_id: "t4" }),
    tool("t_tool", "TodoWrite", { todos: [] }),
  ]);

  const byId = new Map(p.actions.map((a) => [a.id, a]));
  const get = (id: string): Action => {
    const action = byId.get(`opus:s1:${id}`);
    assert.ok(action, `action ${id}`);
    return action;
  };

  assert.equal(get("t_read").kind, "read");
  assert.equal(get("t_read").title, "web/server/opus.ts");
  assert.equal(get("t_grep").kind, "search");
  assert.equal(get("t_grep").title, "projectKey in src");
  assert.equal(get("t_glob").kind, "search");
  assert.equal(get("t_glob").title, "**/*.ts");
  assert.equal(get("t_search").kind, "web");
  assert.equal(get("t_search").title, "claude code stream json");
  assert.equal(get("t_fetch").kind, "web");
  assert.equal(get("t_fetch").title, "https://example.com/doc");

  assert.equal(get("t_wait").kind, "tool");
  assert.equal(get("t_wait").title, "waiting for builders");
  assert.equal(get("t_result").kind, "review");
  assert.equal(get("t_result").title, "review t1");
  assert.equal(get("t_result").task, "t1");
  assert.equal(get("t_diff").kind, "review");
  assert.equal(get("t_diff").title, "review t2");
  assert.equal(get("t_merge").kind, "merge");
  assert.equal(get("t_merge").title, "merge t1, t2");
  assert.equal(get("t_delegate").kind, "spec");
  assert.equal(get("t_delegate").title, "delegate 2 tasks");
  assert.equal(get("t_reply").kind, "reply");
  assert.equal(get("t_reply").task, "t3");
  assert.equal(get("t_other").kind, "answer");
  assert.equal(get("t_unknown").kind, "tool");
  assert.equal(get("t_unknown").title, "status all");
  assert.equal(get("t_tool").kind, "tool");
});

test("the foreman tool kinds the spec names are all covered", () => {
  const tool = (id: string, name: string, input: Record<string, unknown> = {}) => ({
    type: "assistant",
    t: 2000,
    message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input }] },
  });
  const p = parse([
    init,
    tool("n", "mcp__foreman__note", { task_id: "t1", text: "heads up" }),
    tool("s", "mcp__foreman__stop", { task_id: "t1" }),
    tool("d", "mcp__foreman__discard", { task_id: "t1" }),
    tool("one", "mcp__foreman__delegate", { id: "t9" }),
  ]);
  const kinds = p.actions.map((a) => a.kind);
  assert.deepEqual(kinds, ["note", "stop", "discard", "spec"]);
  assert.equal(p.actions[3].title, "delegate 1 task");
});

test("usage is per assistant message and counted once", () => {
  // The same message id twice (a replay) must not count twice, and the turn's
  // result line (output_tokens 6) is not added on top of the message (12).
  const p = parse([init, assistant, assistant, result]);
  assert.deepEqual(p.tokens, { input: 2, output: 12, reasoning: 0, cacheRead: 19606, cacheWrite: 19074 });
  assert.equal(p.samples.length, 1);
  assert.equal(p.samples[0].at, 2000);
  assert.deepEqual(p.samples[0].tokens, { input: 2, output: 12, reasoning: 0, cacheRead: 19606, cacheWrite: 19074 });
  // Context is the input size of the last call: uncached + both cache kinds.
  assert.equal(p.contextTokens, 2 + 19606 + 19074);
  assert.equal(p.costUsd, 0.1566412);
  assert.equal(p.costs.length, 1);
  assert.equal(p.costs[0].at, 3000);
});

test("a partial message is not counted; its turn is counted from the result line", () => {
  // Real shape of a streamed turn: the assistant line carries the partial
  // message (no stop_reason, usage still the message_start placeholder) and the
  // result line carries the turn's real usage.
  const partial = {
    type: "assistant",
    t: 2000,
    message: {
      id: "msg_partial",
      content: [{ type: "text", text: "I'm ready." }],
      stop_reason: null,
      usage: {
        input_tokens: 2,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 40741,
      },
    },
  };
  const finished = {
    type: "result",
    subtype: "success",
    is_error: false,
    t: 3000,
    result: "I'm ready.",
    total_cost_usd: 0.32,
    usage: {
      input_tokens: 2,
      output_tokens: 8,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 40741,
      output_tokens_details: { thinking_tokens: 3 },
    },
  };

  const p = parse([init, partial, finished]);
  assert.deepEqual(p.tokens, { input: 2, output: 8, reasoning: 3, cacheRead: 0, cacheWrite: 40741 });
  assert.equal(p.samples.length, 1, "one sample for the turn");
  assert.equal(p.samples[0].at, 3000);
  assert.equal(p.contextTokens, 2 + 0 + 40741);
  assert.ok(p.actions.some((a) => a.kind === "message" && a.title === "I'm ready."), "the text still shows");
});

test("each turn counts once: a complete message, otherwise its result line", () => {
  const partial = (id: string) => ({
    type: "assistant",
    t: 5000,
    message: {
      id,
      content: [{ type: "text", text: "second turn" }],
      stop_reason: null,
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  });
  const secondResult = {
    type: "result",
    subtype: "success",
    t: 6000,
    result: "second turn",
    total_cost_usd: 0.01,
    usage: { input_tokens: 2, output_tokens: 5, cache_creation_input_tokens: 10 },
  };
  const p = parse([init, assistant, result, partial("msg_p2"), secondResult]);
  // Turn one from its complete message, turn two from its result line.
  assert.deepEqual(p.tokens, { input: 4, output: 17, reasoning: 0, cacheRead: 19606, cacheWrite: 19084 });
  assert.equal(p.samples.length, 2);
  assert.equal(p.samples[1].at, 6000);
  assert.equal(p.contextTokens, 2 + 10, "the last complete call is turn two");
});

test("generation time comes from the tFirst the manager stamps", () => {
  // tFirst is the first streamed delta of the message, t the finished message:
  // the time the model spent emitting, not the time the request took.
  const stamped = { ...assistant, t: 2000, tStart: 1500, tFirst: 1800 };
  const p = parse([init, stamped]);
  assert.equal(p.genMs, 200);
  assert.equal(p.genOutput, 12);
  assert.equal(p.samples.length, 1);
  assert.equal(p.samples[0].genMs, 200);
});

test("a line without tFirst is left out of the speed, not measured from tStart", () => {
  // An older transcript has tStart (message_start) but no tFirst. Counting
  // tStart -> t as generation would include prompt reading, so it is skipped.
  const old = { ...assistant, tStart: 1500 };
  const p = parse([init, old]);
  assert.equal(p.genMs, 0);
  assert.equal(p.genOutput, 0);
  assert.equal(p.samples.length, 1, "the tokens are still counted");
  assert.equal(p.samples[0].genMs, null);
  assert.deepEqual(speedOf(p, 3000), { avgTokPerSec: null, recentTokPerSec: null });
});

test("a split message is timed per message and its turn counted from the result line", () => {
  // The real shape of claude 2.1.330: one message id, one assistant line per
  // content block, stop_reason null on every line, the same placeholder usage
  // repeated on each, and a tool result between the lines of parallel calls.
  const line = (at: number, block: unknown) => ({
    type: "assistant",
    t: at,
    tStart: 10_000,
    tFirst: 11_000,
    message: {
      id: "msg_split",
      content: [block],
      stop_reason: null,
      usage: { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 900 },
    },
  });
  const toolResult = (at: number) => ({
    type: "user",
    t: at,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "ok" }] },
  });
  const turnResult = {
    type: "result",
    subtype: "success",
    is_error: false,
    t: 20_000,
    result: "Done.",
    total_cost_usd: 0.5,
    usage: { input_tokens: 6, output_tokens: 900, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 900 },
  };
  const p = parse([
    init,
    line(12_000, { type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls" } }),
    toolResult(12_500),
    line(13_000, { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "pwd" } }),
    toolResult(13_500),
    // 11 s of generation: tFirst -> the last line of the message.
    turnResult,
  ]);

  // The placeholder usage is not counted per message: the turn's result line
  // carries the real usage once.
  assert.deepEqual(p.tokens, { input: 6, output: 900, reasoning: 0, cacheRead: 40_000, cacheWrite: 900 });
  assert.equal(p.samples.length, 1);
  assert.equal(p.samples[0].genMs, 2_000, "the message's tFirst -> its last line, counted once");
  assert.equal(p.genOutput, 900);
  const speed = speedOf(p, 30_000);
  assert.equal(speed.avgTokPerSec, 450);
  assert.equal(p.contextTokens, 6 + 40_000 + 900);
});

test("the manager's message_usage record gives a split message its exact tokens", () => {
  // The message_delta usage the manager writes at the end of the message: the
  // exact output count, so the message is counted as a call and its turn's
  // result line is not added on top.
  const first = {
    type: "assistant",
    t: 12_000,
    tFirst: 11_000,
    message: {
      id: "msg_exact",
      content: [{ type: "thinking", thinking: "planning" }],
      stop_reason: null,
      usage: { input_tokens: 2, output_tokens: 8 },
    },
  };
  const second = {
    type: "assistant",
    t: 15_000,
    tFirst: 11_000,
    message: {
      id: "msg_exact",
      content: [{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "git status" } }],
      stop_reason: null,
      usage: { input_tokens: 2, output_tokens: 8 },
    },
  };
  const usageRecord = {
    type: "message_usage",
    t: 15_100,
    id: "msg_exact",
    usage: { input_tokens: 2, output_tokens: 2_400, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 1_000 },
  };
  const turnResult = {
    type: "result",
    subtype: "success",
    is_error: false,
    t: 15_500,
    result: "Done.",
    total_cost_usd: 0.2,
    usage: { input_tokens: 2, output_tokens: 2_400, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 1_000 },
  };
  const p = parse([init, first, second, usageRecord, turnResult]);

  assert.deepEqual(p.tokens, { input: 2, output: 2_400, reasoning: 0, cacheRead: 30_000, cacheWrite: 1_000 });
  assert.equal(p.samples.length, 1, "the message, not also its result line");
  assert.equal(p.samples[0].at, 15_000, "at the last line of the message");
  assert.equal(p.samples[0].genMs, 4_000);
  assert.equal(speedOf(p, 20_000).avgTokPerSec, 600);
});

test("a message with a stop_reason still counts from its own line", () => {
  // The CLI versions that send a whole message per line are unchanged: their
  // line carries the real usage, so no result line is needed.
  const stamped = { ...assistant, t: 2000, tFirst: 1800 };
  const p = parse([init, stamped, { ...result, usage: { input_tokens: 99, output_tokens: 99 } }]);
  assert.deepEqual(p.tokens, { input: 2, output: 12, reasoning: 0, cacheRead: 19606, cacheWrite: 19074 });
  assert.equal(p.samples.length, 1);
});

test("speedOf is the generated tokens over the generation time, recent too", () => {
  const now = 1_000_000;
  const call = (at: number, output: number, genMs: number | null) => ({
    at,
    tokens: { input: 5, output, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    genMs,
  });
  const p: ClaudeParse = {
    ...parse([init]),
    genMs: 4000,
    genOutput: 400,
    samples: [
      call(now - 90_000, 300, 3000), // outside the last minute
      call(now - 20_000, 100, 1000),
      call(now - 5_000, 50, null), // no tFirst: no time, so no rate
    ],
  };
  const speed = speedOf(p, now);
  assert.equal(speed.avgTokPerSec, 100);
  assert.equal(speed.recentTokPerSec, 100, "100 tokens in 1 s of generation");
  assert.deepEqual(speedOf(parse([init]), now), { avgTokPerSec: null, recentTokPerSec: null });
});

test("the rate-limit windows convert resetsAt from seconds to milliseconds", () => {
  const p = parse([init, rateLimit]);
  assert.ok(p.rateLimit?.fiveHour);
  assert.equal(p.rateLimit.fiveHour.utilization, 0.04);
  assert.equal(p.rateLimit.fiveHour.resetsAt, 1796764800 * 1000);
  assert.ok(p.rateLimit.sevenDay);
  assert.equal(p.rateLimit.sevenDay.utilization, 0.24);
  assert.equal(p.rateLimit.sevenDay.resetsAt, 1796821200 * 1000);
});

test("a user text line is your message, numbered from one", () => {
  const first = { type: "user", t: 900, message: { role: "user", content: "Plan the next step\nUse the plan file" } };
  const second = { type: "user", t: 3500, message: { role: "user", content: "Do it" } };
  const p = parse([init, first, assistant, second]);
  const mine = p.actions.filter((a) => a.actor === "you");
  assert.equal(mine.length, 2);
  assert.equal(mine[0].id, "opus:s1:user:1");
  assert.equal(mine[0].kind, "message");
  assert.equal(mine[0].title, "Plan the next step");
  // Attachment names are the output; a message with none has no output.
  assert.equal(mine[0].output, undefined);
  assert.equal(mine[1].id, "opus:s1:user:2");
  assert.equal(p.userMessages, 2);
  assert.equal(p.firstMessage, "Plan the next step");
});

test("attachment names ride in the output, one name per line", () => {
  const sent = {
    type: "user",
    t: 900,
    attachments: ["a.png", "b.pdf"],
    message: { role: "user", content: "Look at these\nwith annotations" },
  };
  const p = parse([init, sent]);
  const mine = p.actions.filter((a) => a.actor === "you");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].title, "Look at these");
  assert.equal(mine[0].output, "a.png\nb.pdf");
});

test("a failed result becomes an error action and a failure flag", () => {
  const failed = {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    t: 4000,
    result: "the model rejected the request",
    total_cost_usd: 0.01,
  };
  const p = parse([init, assistant, failed]);
  assert.equal(p.failed, true);
  assert.equal(p.lastError, "the model rejected the request");
  const error = find(p.actions, "error");
  assert.equal(error.title, "the model rejected the request");
  assert.equal(error.status, "error");
});

test("an answered permission stays in the history", () => {
  const line = { type: "opus_permission", request_id: "req-1", tool: "Bash", allow: true, t: 4200 };
  const p = parse([init, line]);
  const action = find(p.actions, "permission");
  assert.equal(action.title, "allowed Bash");
  assert.equal(action.id, "opus:s1:permission:req-1");
  assert.equal(action.status, "ok");
});

test("an empty or broken stream parses to nothing", () => {
  const p = parseClaude("", ctx);
  assert.equal(p.actions.length, 0);
  assert.equal(p.tokens.output, 0);
  assert.equal(p.lastAt, null);

  const broken = parseClaude("not json\n{\"type\":\"assistant\"\n\n", ctx);
  assert.equal(broken.actions.length, 0);
  assert.equal(broken.lastAt, null);
});

test("phaseFor maps the foreman tools to their phase", () => {
  assert.equal(phaseFor("mcp__foreman__wait_any"), "waiting_builders");
  assert.equal(phaseFor("mcp__foreman__result"), "reviewing");
  assert.equal(phaseFor("mcp__foreman__diff"), "reviewing");
  assert.equal(phaseFor("mcp__foreman__merge"), "merging");
  assert.equal(phaseFor("Bash"), "tool");
  assert.equal(phaseFor("mcp__foreman__delegate"), "tool");
});

test("streamEventInfo finds text deltas and message edges", () => {
  assert.deepEqual(streamEventInfo({ type: "stream_event", event: { type: "message_start" } }), { kind: "start" });
  assert.deepEqual(streamEventInfo({ type: "stream_event", event: { type: "message_stop" } }), { kind: "stop" });
  assert.deepEqual(
    streamEventInfo({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "probe ok" } },
    }),
    { kind: "delta", text: "probe ok" },
  );
  // Any content delta marks the start of generation, text or not.
  assert.deepEqual(
    streamEventInfo({
      type: "stream_event",
      event: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":" } },
    }),
    { kind: "delta", inputBytes: 8 },
  );
  assert.deepEqual(
    streamEventInfo({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta" } } }),
    { kind: "delta" },
  );
  // A tool call's input stream: the block names the tool, the deltas its bytes.
  assert.deepEqual(
    streamEventInfo({
      type: "stream_event",
      event: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__foreman__delegate_batch", input: {} } },
    }),
    { kind: "block_start", index: 2, blockType: "tool_use", blockName: "mcp__foreman__delegate_batch" },
  );
  // The message's own final usage arrives as message_delta, and the id with it.
  assert.deepEqual(
    streamEventInfo({ type: "stream_event", event: { type: "message_start", message: { id: "msg_9" } } }),
    { kind: "start", messageId: "msg_9" },
  );
  assert.deepEqual(
    streamEventInfo({
      type: "stream_event",
      event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: 4, output_tokens: 640 } },
    }),
    { kind: "usage", usage: { input_tokens: 4, output_tokens: 640 } },
  );
  // The manager times a thinking block from its edges.
  assert.deepEqual(
    streamEventInfo({
      type: "stream_event",
      event: { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" } },
    }),
    { kind: "block_start", index: 1, blockType: "thinking" },
  );
  assert.deepEqual(
    streamEventInfo({ type: "stream_event", event: { type: "content_block_stop", index: 1 } }),
    { kind: "block_stop", index: 1 },
  );
  assert.equal(streamEventInfo({ type: "assistant" }), null);
  assert.equal(streamEventInfo(null), null);
});

test("a turn that ends with a question leaves Opus asking you", () => {
  assert.equal(phaseAfterTurn("Should I merge it?"), "asking_you");
  assert.equal(phaseAfterTurn("Done."), "idle");
  assert.equal(phaseAfterTurn(""), "idle");
});

test("context diagnostics come from init, calls and compact lines", () => {
  const initFull = {
    ...init,
    skills: ["foreman", "antialgorithm"],
    mcp_servers: [
      { name: "foreman", status: "connected" },
      { name: "shared-memory", status: "connected" },
      { name: "offline-server", status: "failed" },
    ],
  };
  const second = {
    ...assistant,
    t: 5000,
    message: {
      ...assistant.message,
      id: "msg_012",
      usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 20000, cache_creation_input_tokens: 0 },
    },
  };
  const compact = {
    type: "system",
    subtype: "compact_boundary",
    t: 5500,
    compact_metadata: { trigger: "auto", pre_tokens: 900, post_tokens: 120 },
  };
  const p = parse([initFull, assistant, second, compact]);

  // used is the last complete call; startupTokens the first call of the process.
  assert.equal(p.context.used, 10 + 20000);
  assert.equal(p.context.startupTokens, 2 + 19606 + 19074);
  assert.equal(p.context.compactions, 1);
  assert.equal(p.context.lastCompactAt, 5500);
  assert.deepEqual(p.context.skills, ["foreman", "antialgorithm"]);
  assert.equal(p.context.mcpServers.length, 2);
  assert.deepEqual(p.context.mcpServers, ["foreman", "shared-memory"]);
  assert.equal(p.context.toolCount, 2);
});

test("a resumed process measures its own startup cost", () => {
  const resumed = { ...init, t: 6000, tools: ["Bash"] };
  const call = {
    ...assistant,
    t: 7000,
    message: {
      ...assistant.message,
      id: "msg_099",
      usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 30000, cache_creation_input_tokens: 100 },
    },
  };
  const p = parse([init, assistant, resumed, call]);
  // The last init line starts a new process; its first call is the startup cost.
  assert.equal(p.context.startupTokens, 5 + 30000 + 100);
  assert.equal(p.context.used, 5 + 30000 + 100);
  assert.equal(p.context.toolCount, 1);
});

test("no context before a complete call", () => {
  const p = parse([init]);
  assert.equal(p.context.used, null);
  assert.equal(p.context.startupTokens, null);
  assert.equal(p.context.contextWindow, null);
  assert.equal(p.context.compactions, 0);
  assert.equal(p.context.lastCompactAt, null);
});

test("the context window comes from result.modelUsage", () => {
  const withWindow = {
    ...result,
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 2,
        outputTokens: 6,
        cacheReadInputTokens: 19606,
        cacheCreationInputTokens: 19074,
        contextWindow: 196608,
        maxOutputTokens: 32000,
      },
    },
  };
  const p = parse([init, assistant, withWindow]);
  assert.equal(p.context.contextWindow, 196608);
  // A result without modelUsage leaves it unknown.
  assert.equal(parse([init, assistant, result]).context.contextWindow, null);
});
