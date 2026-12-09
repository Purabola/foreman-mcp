#!/usr/bin/env node
// A stand-in for `claude` in bench/run.mjs tests. It never calls a model and
// speaks the same stream-json protocol as the real CLI: an init line with the
// session facts, a rate_limit_event, streamed assistant text, and one result
// line per turn.
//
// Two roles:
//   - probe: a prompt on argv (the limit probe) prints init + rate limit + result once, then exits.
//   - run:   the prompt arrives as a user line on stdin; every such line is one turn,
//            then it waits for the next line. A closed stdin ends the process.
//
// Env:
//   FOREMAN_FAKE_MODE            finish (default) | hang (never ends a turn)
//   FOREMAN_FAKE_FIVE_HOUR       0..1, default 0.04
//   FOREMAN_FAKE_FIVE_HOUR_SEQ   comma list: the nth limit probe reports the nth value (the last one repeats);
//                                needs FOREMAN_FAKE_ARGS, whose ".seq" file counts the probes
//   FOREMAN_FAKE_SEVEN_DAY       0..1, default 0.24
//   FOREMAN_FAKE_API_KEY_SOURCE  apiKeySource in the init line, default "none"
//   FOREMAN_FAKE_SKILLS          comma list of loaded skills
//   FOREMAN_FAKE_DROP_TOOL       comma list of tools to leave out of the init tools list
//   FOREMAN_FAKE_ADD_TOOL        comma list of tools to force into the init tools list
//   FOREMAN_FAKE_SESSION         session id
//   FOREMAN_FAKE_ARGS            file that gets one JSON object per spawn
//   FOREMAN_FAKE_LOG             file that gets every stdin line
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const VALUE_FLAGS = new Set([
  "--input-format",
  "--output-format",
  "--model",
  "--effort",
  "--mcp-config",
  "--settings",
  "--append-system-prompt",
  "--permission-mode",
  "--allowedTools",
  "--allowed-tools",
  "--disallowedTools",
  "--disallowed-tools",
  "--max-turns",
  "--thinking-display",
  "--resume",
  "--add-dir",
  "--permission-prompts",
  "--permission-prompt-tool",
]);

const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (VALUE_FLAGS.has(arg)) {
    flags[arg] = argv[i + 1] ?? "";
    i += 1;
  } else if (arg.startsWith("-")) {
    flags[arg] = true;
  } else {
    positional.push(arg);
  }
}

if (process.env.FOREMAN_FAKE_ARGS) {
  fs.appendFileSync(process.env.FOREMAN_FAKE_ARGS, JSON.stringify({ argv, cwd: process.cwd() }) + "\n");
}

const sessionId = flags["--resume"] || process.env.FOREMAN_FAKE_SESSION || "fake-session-1";
const mode = process.env.FOREMAN_FAKE_MODE ?? "finish";
let fiveHour = Number(process.env.FOREMAN_FAKE_FIVE_HOUR ?? "0.04");
const sevenDay = Number(process.env.FOREMAN_FAKE_SEVEN_DAY ?? "0.24");
const apiKeySource = process.env.FOREMAN_FAKE_API_KEY_SOURCE ?? "none";
const skills = (process.env.FOREMAN_FAKE_SKILLS ?? "foreman,antialgorithm,antislop-design,ste80-humanizer")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

function splitList(value) {
  return String(value ?? "")
    .split(/[,\s]+/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function mcpServers() {
  const file = flags["--mcp-config"];
  if (!file) return [];
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    return Object.keys(config.mcpServers ?? {}).map((name) => ({ name, status: "connected", source: "dynamic" }));
  } catch {
    return [];
  }
}

function toolNames() {
  const denied = new Set(splitList(flags["--disallowedTools"] ?? flags["--disallowed-tools"]));
  const drop = new Set(splitList(process.env.FOREMAN_FAKE_DROP_TOOL));
  const names = [];
  for (const name of splitList(flags["--allowedTools"] ?? flags["--allowed-tools"])) {
    if (denied.has(name) || drop.has(name)) continue;
    if (name.endsWith("__*")) {
      const base = name.slice(0, -1); // keeps the trailing "__"
      names.push(`${base}wait_any`);
      continue;
    }
    names.push(name);
  }
  // A tool the CLI might name even when it is not in the allow list.
  for (const name of splitList(process.env.FOREMAN_FAKE_ADD_TOOL)) if (!names.includes(name)) names.push(name);
  return names;
}

const send = (line) => {
  process.stdout.write(JSON.stringify(line) + "\n");
};

function sendInit() {
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd: process.cwd(),
    model: flags["--model"] || "claude-opus-5-5",
    permissionMode: flags["--permission-mode"] || "default",
    apiKeySource,
    version: "2.1.330-fake",
    skills,
    mcp_servers: mcpServers(),
    tools: toolNames(),
  });
}

function sendRateLimit() {
  send({
    type: "rate_limit_event",
    session_id: sessionId,
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization: fiveHour, resetsAt: Math.round(Date.now() / 1000) + 3600 },
        seven_day: { utilization: sevenDay, resetsAt: Math.round(Date.now() / 1000) + 86400 },
      },
    },
  });
}

function usage(input, output, cacheRead, cacheWrite) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

let turnNo = 0;

// One "running" foreman task whose project is the workspace, so a test can
// watch arm F nudge on a live builder and stop it at the end.
function writeRunningTask() {
  const home = process.env.FOREMAN_HOME;
  if (!home) return;
  const dir = path.join(home, "tasks", "fake1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({ id: "fake1", title: "Fake engine", mode: "build", project: process.cwd(), state: "running" }),
  );
}

function runTurn(text) {
  turnNo += 1;
  const reply = `Fake run, turn ${turnNo}: ${text.slice(0, 80)}`;
  if (process.env.FOREMAN_FAKE_TASK === "1" && turnNo === 1) writeRunningTask();
  // Partial messages as the CLI streams them. The harness keeps only the
  // framing events, so the second delta below must not appear in stream.jsonl.
  send({ type: "stream_event", event: { type: "message_start", message: { id: `msg_${turnNo}` } } });
  send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
  send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Fake thinking." } } });
  send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  send({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: reply } } });
  send({
    type: "assistant",
    session_id: sessionId,
    message: {
      id: `msg_${turnNo}`,
      model: flags["--model"] || "claude-opus-5-5",
      role: "assistant",
      content: [{ type: "text", text: reply }],
      usage: usage(100, 12, 1000, 40),
      stop_reason: "end_turn",
    },
  });
  send({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
  send({ type: "stream_event", event: { type: "message_stop" } });
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: reply,
    total_cost_usd: 0.0123,
    duration_ms: 200,
    num_turns: turnNo,
    usage: usage(140, 35, 1200, 40),
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 140,
        outputTokens: 35,
        cacheReadInputTokens: 1200,
        cacheCreationInputTokens: 40,
        costUSD: 0.0123,
        contextWindow: 196608,
      },
    },
  });
}

if (positional.length > 0 && process.env.FOREMAN_FAKE_FIVE_HOUR_SEQ && process.env.FOREMAN_FAKE_ARGS) {
  const seqFile = `${process.env.FOREMAN_FAKE_ARGS}.seq`;
  let n = 0;
  try {
    n = Number(fs.readFileSync(seqFile, "utf8")) || 0;
  } catch {
    /* first probe */
  }
  fs.writeFileSync(seqFile, String(n + 1));
  const values = process.env.FOREMAN_FAKE_FIVE_HOUR_SEQ.split(",").map(Number);
  fiveHour = values[Math.min(n, values.length - 1)];
}

sendInit();
sendRateLimit();

if (positional.length > 0) {
  // Probe role: one turn from the prompt on argv, then exit.
  runTurn(positional.join(" "));
  process.exit(0);
}

if (mode === "hang") {
  // A turn that never ends: the harness has to hit its cap.
  send({ type: "stream_event", event: { type: "message_start", message: { id: "msg_hang" } } });
  setInterval(() => {}, 1_000);
} else {
  let queue = Promise.resolve();
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (process.env.FOREMAN_FAKE_LOG) fs.appendFileSync(process.env.FOREMAN_FAKE_LOG, trimmed + "\n");
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (parsed?.type !== "user") return;
    const content = parsed.message?.content;
    const text = typeof content === "string" ? content : "";
    queue = queue.then(() => {
      runTurn(text);
    });
  });
  input.on("close", () => {
    queue.then(() => process.exit(0), () => process.exit(0));
  });
}
