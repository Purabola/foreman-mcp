#!/usr/bin/env node
// A stand-in for `claude` in the manager's tests. It speaks the same
// stream-json protocol as the real CLI (docs/opus-headless.md): an init line,
// a rate-limit line, streamed assistant text, tool calls, a permission
// request that waits for a control_response, and a result line per turn.
//
// It never calls a model and never reads ~/.foreman. Two env vars let a test
// watch it from outside:
//   FAKE_CLAUDE_ARGS  file that gets one JSON object per spawn: argv, cwd, env
//   FAKE_CLAUDE_LOG   file that gets every stdin line as it arrives
//
// A prompt with the word "split" makes it write the answer as claude 2.1.330
// does: one assistant line per content block, same message id, stop_reason
// null, and the thinking timing only on the line after the thinking block.
import fs from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);

function recordArgs() {
  const file = process.env.FAKE_CLAUDE_ARGS;
  if (!file) return;
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value;
  fs.appendFileSync(file, JSON.stringify({ argv, cwd: process.cwd(), env }) + "\n");
}
recordArgs();

const resumeAt = argv.indexOf("--resume");
const resumeId = resumeAt >= 0 ? argv[resumeAt + 1] : null;
const sessionId = resumeId ?? process.env.FAKE_CLAUDE_SESSION ?? "fake-session-1";
const modeAt = argv.indexOf("--permission-mode");
const permissionMode = modeAt >= 0 ? argv[modeAt + 1] : "default";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const send = (line) => {
  process.stdout.write(JSON.stringify(line) + "\n");
};

send({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  model: "claude-opus-5-5",
  permissionMode,
  skills: ["foreman", "antialgorithm", "antislop-design", "ste80-humanizer"],
  mcp_servers: [
    { name: "foreman", status: "connected", source: "dynamic" },
    { name: "shared-memory", status: "connected", source: "dynamic" },
    { name: "not-connected", status: "failed", source: "dynamic" },
  ],
  tools: ["Bash", "Read", "Grep", "Glob", "mcp__foreman__wait_any"],
});

send({
  type: "rate_limit_event",
  session_id: sessionId,
  rate_limit_info: {
    status: "allowed",
    unifiedWindows: {
      five_hour: { utilization: 0.04, resetsAt: 1796764800 },
      seven_day: { utilization: 0.24, resetsAt: 1796821200 },
    },
  },
});

let turnNo = 0;
let pending = null; // { requestId, resolve }

const usage = (input, output, cacheRead, cacheWrite) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
});

function delta(text) {
  send({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } } });
}

function messageStart(id) {
  send({ type: "stream_event", event: { type: "message_start", message: { id } } });
}

function messageStop() {
  send({ type: "stream_event", event: { type: "message_stop" } });
}

function assistant(id, content, tokens, stopReason = "tool_use") {
  send({
    type: "assistant",
    session_id: sessionId,
    message: { id, model: "claude-opus-5-5", role: "assistant", content, usage: tokens, stop_reason: stopReason },
  });
}

// message_delta carries the message's cumulative usage, message_stop its end.
// The manager records that usage as the message's exact output count: the
// assistant lines of a split message only repeat the message_start placeholder.
function messageDelta(tokens) {
  send({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: tokens } });
}

// A tool call whose input streams: content_block_start, one input_json_delta
// per fragment, then content_block_stop. A big delegate_batch writes 67 KB this
// way over minutes, so the manager can show the writing phase and its bytes.
async function streamToolUse(index, id, name, input, fragments, gapMs) {
  send({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } } });
  const json = JSON.stringify(input);
  const size = Math.ceil(json.length / fragments);
  for (let at = 0; at < json.length; at += size) {
    send({
      type: "stream_event",
      event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(at, at + size) } },
    });
    await sleep(gapMs);
  }
  send({ type: "stream_event", event: { type: "content_block_stop", index } });
}

function textBlock(text) {
  return { type: "text", text };
}

function thinkingBlock(thinking) {
  return { type: "thinking", thinking, signature: "fake-signature" };
}

function waitForPermission() {
  return new Promise((resolve) => {
    pending = { resolve };
  });
}

async function runTurn(text, images) {
  turnNo += 1;
  const turn = turnNo;

  if (/\bfail\b/.test(text)) {
    process.stderr.write("fake claude: the model rejected the request\n");
    process.exit(3);
  }

  if (/\bcompact\b/.test(text)) {
    send({
      type: "system",
      subtype: "compact_boundary",
      session_id: sessionId,
      compact_metadata: { trigger: "auto", pre_tokens: 900, post_tokens: 120 },
    });
  }

  const heard = images > 0 ? `${text} (+${images} image${images === 1 ? "" : "s"})` : text;
  const reply = `Fake Opus heard you: ${heard}`;
  // 2.1.330 writes one API message as several assistant lines with the same
  // message id, one content block per line. The line for a block arrives
  // before that block's stop, so a thinking block's timing lands on the line
  // that follows it, never on its own.
  const split = /\bsplit\b/.test(text);
  messageStart(`msg_${turn}_1`);
  // A thinking block, as --thinking-display summarized streams it: the summary
  // text arrives as thinking_delta, and the block edges give the duration.
  send({
    type: "stream_event",
    event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  });
  send({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "Fake thinking summary." },
    },
  });
  if (split) {
    assistant(`msg_${turn}_1`, [thinkingBlock("Fake thinking summary.")], usage(100, 6, 1000, 40), null);
    await sleep(30);
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    send({
      type: "stream_event",
      event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    });
    delta("Fake Opus ");
    delta(`heard you: ${heard}`);
    assistant(`msg_${turn}_1`, [textBlock(reply)], usage(100, 12, 1000, 40), null);
    send({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });
  } else {
    await sleep(30);
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    delta("Fake Opus ");
    delta(`heard you: ${heard}`);
    assistant(`msg_${turn}_1`, [thinkingBlock("Fake thinking summary."), textBlock(reply)], usage(100, 12, 1000, 40));
  }
  messageStop();

  let finalText = "Done.";

  if (/needs-permission/.test(text)) {
    const input = { command: "touch spike-file.txt", description: "Create empty spike file" };
    assistant(
      `msg_${turn}_2`,
      [{ type: "tool_use", id: "toolu_perm", name: "Bash", input }],
      usage(120, 9, 1100, 0),
    );
    const requestId = "req-perm-1";
    const answer = waitForPermission();
    send({
      type: "control_request",
      request_id: requestId,
      session_id: sessionId,
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        display_name: "Bash",
        input,
        description: "Create empty spike file",
        permission_suggestions: [],
      },
    });
    const response = await answer;
    const behavior = response?.response?.response?.behavior === "allow" ? "allow" : "deny";
    send({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_perm",
            content: behavior === "allow" ? "created spike-file.txt" : "Denied from dashboard",
            is_error: behavior !== "allow",
          },
        ],
      },
    });
    finalText = behavior === "allow" ? "Created the file." : "I did not create the file.";
  } else if (/\btool\b/.test(text)) {
    assistant(
      `msg_${turn}_2`,
      [{ type: "tool_use", id: "toolu_status", name: "Bash", input: { command: "git status --short" } }],
      usage(120, 8, 1100, 0),
    );
    send({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_status", content: " M web/server/opus.ts", is_error: false }],
      },
    });
    finalText = "Read the status.";
  } else if (/\bwriting\b/.test(text)) {
    // A tool call whose input streams for over a second: the manager shows the
    // writing phase with its byte count, then the tool phase.
    const input = {
      tasks: Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, spec: `task ${i} `.repeat(12) })),
    };
    messageStart(`msg_${turn}_2`);
    await streamToolUse(2, "toolu_write", "mcp__foreman__delegate_batch", input, 24, 60);
    // The assistant line carries the message_start placeholder, as claude
    // 2.1.330 does; the exact count arrives in message_delta.
    assistant(
      `msg_${turn}_2`,
      [{ type: "tool_use", id: "toolu_write", name: "mcp__foreman__delegate_batch", input }],
      usage(120, 3, 1100, 0),
      null,
    );
    messageDelta(usage(120, 900, 1100, 0));
    messageStop();
    send({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_write", content: "k0 → t1\nk1 → t2", is_error: false },
        ],
      },
    });
    finalText = "Delegated the batch.";
  } else if (/question/.test(text)) {
    finalText = "Should I merge it?";
  }

  messageStart(`msg_${turn}_9`);
  delta(finalText);
  assistant(`msg_${turn}_9`, [textBlock(finalText)], usage(140, 6, 1200, 0));
  messageStop();

  send({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: finalText,
    total_cost_usd: 0.0123,
    duration_ms: 900,
    usage: usage(140, 35, 1200, 40),
    // The real CLI reports the window it used per model on every result.
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 140,
        outputTokens: 35,
        cacheReadInputTokens: 1200,
        cacheCreationInputTokens: 40,
        webSearchRequests: 0,
        costUSD: 0.0123,
        contextWindow: 196608,
        maxOutputTokens: 32000,
      },
    },
  });
}

let queue = Promise.resolve();

function onLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  const log = process.env.FAKE_CLAUDE_LOG;
  if (log) fs.appendFileSync(log, trimmed + "\n");

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (parsed?.type === "control_response") {
    if (pending) {
      const { resolve } = pending;
      pending = null;
      resolve(parsed);
    }
    return;
  }

  if (parsed?.type === "user") {
    const content = parsed.message?.content;
    if (typeof content === "string") {
      if (!content) return;
      queue = queue.then(() => runTurn(content, 0)).catch(() => {});
      return;
    }
    // Content blocks, as a message with attachments arrives: images and text.
    if (!Array.isArray(content)) return;
    const texts = [];
    let images = 0;
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
      else if (block?.type === "image") images += 1;
    }
    const text = texts.join("\n");
    if (!text) return;
    queue = queue.then(() => runTurn(text, images)).catch(() => {});
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", onLine);
input.on("close", () => {
  // A closed stdin means the manager is done; let queued turns finish first.
  queue.then(() => process.exit(0), () => process.exit(0));
});