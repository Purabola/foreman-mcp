#!/usr/bin/env node
// Write the recorded raw logs that bench/test/collect.test.mjs runs on.
//
//   node bench/fixtures/make-raw.mjs [--out <dir>]
//
// It owns runs/<runId>/raw/** for the four fixture runs and nothing else: the
// rest of the fixture root (schedule.json, judge/, playtest/, runs/<id>/grade/)
// is written by other harness parts and is left alone.
//
// Deterministic: no clock, no random. The shapes are copied from real files on
// this machine (a Claude Code stream-json session in ~/.foreman/opus, subagent
// transcripts in ~/.claude/projects/*/subagents, and foreman task folders in
// ~/.foreman/tasks), with the token counts of a real run so the collected
// metrics cost what a real run costs. Paths say /Users/bench and no personal
// text is kept.
//
// Every run is built from a table below; the numbers the tests assert are the
// sums of those tables (tokens per message, step counts, interval overlaps).
//
// make-raw-ballast.mjs imports runFiles() from here and passes its own output
// folder, prompt and run table, so both fixtures write raw logs in one format.
// Importing this file does nothing: the generator runs only as a script.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The same table collect.mjs prices with, so the result lines' own costUSD and
// total_cost_usd agree with what collect computes from the tokens.
const PRICES = JSON.parse(fs.readFileSync(path.join(HERE, "..", "prices.json"), "utf8"));
const CLAUDE = PRICES.models["claude-opus-5-5"];

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const OUT = outAt >= 0 ? path.resolve(args[outAt + 1]) : path.join(HERE, "root");

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const iso = (ms) => new Date(ms).toISOString();

const PROMPT = [
  "FOREMAN TASK: Shuttle, a one-player badminton game.",
  "Read GAME.md in the workspace and build the game it describes. Work until the visible tests pass.",
].join("\n");

const APPEND = "Run id: {RUN}. Work only inside the workspace. Do not ask the user anything.";

// A tool name list per run. The order is the order of the tool_use blocks, so
// the per-name counts in metrics.json are the counts of this list.
const F1_TOOLS = [
  "Read", "Read", "Grep", "Bash", "mcp__foreman__delegate", "Read", "Glob", "Bash", "Grep", "Bash",
  "Read", "mcp__foreman__wait_any", "mcp__foreman__result", "Read", "Grep", "Bash", "mcp__foreman__diff", "Read", "Read", "Bash",
  "Grep", "Read", "mcp__foreman__merge", "Read", "Bash", "mcp__foreman__wait_any", "mcp__foreman__result", "Read", "Read", "Grep",
  "Bash", "Read", "mcp__foreman__result", "mcp__foreman__merge", "Bash", "Read", "Grep", "Read",
];
const F2_TOOLS = [
  "Read", "Grep", "Bash", "mcp__foreman__delegate", "Read", "Read", "mcp__foreman__wait_any", "Grep", "Bash", "Read",
  "mcp__foreman__result", "Read", "Bash", "Grep", "mcp__foreman__merge", "Read", "mcp__foreman__result", "Bash", "Read", "Grep",
  "Read", "mcp__foreman__wait_any", "Bash", "mcp__foreman__merge", "Read", "Grep", "Bash", "mcp__foreman__result", "Read", "Read",
  "Grep", "mcp__foreman__merge", "Read", "Bash", "Grep", "Read", "Bash", "Read",
];
const C1_TOOLS = [
  "Read", "Grep", "Bash", "Read", "Glob", "Task", "Read", "Edit", "Task", "Task",
  "Bash", "Read", "Task", "Grep", "Bash", "Edit", "Read", "Write", "Read", "Bash",
  "Grep", "Edit", "Bash", "Read", "Grep", "Write", "Read", "Grep", "Bash",
];
const C2_TOOLS = [
  "Read", "Grep", "Bash", "Read", "Glob", "Bash", "Read", "Agent", "Edit", "Read",
  "Bash", "Agent", "Read", "Grep", "Edit", "Agent", "Read", "Bash", "Write", "Read",
  "Grep", "Edit", "Bash", "Read", "Write", "Read", "Grep", "Bash", "Edit", "Read",
  "Grep", "Bash",
];

const RUNS = [
  {
    id: "20261201-100000-F-a1b2",
    arm: "F",
    pilot: true,
    at: "2026-12-01T10:00:00.000Z",
    sessionId: "b1c2d3e4-0001-4a01-8a01-000000000001",
    wallMs: 1_170_000, // 19m30s
    capMs: 2_100_000,
    capHit: false,
    finalResult: true,
    messages: 40,
    turnEnds: [30, 40],
    tools: F1_TOOLS,
    tFirstInLine: false,
    // Per message i (1-based), the shape of a real Opus session: the context
    // grows from 25k to ~110k tokens, almost all of it read from cache, with a
    // cache write for the new tokens of each call and one uncached block every
    // eighth call. Summed over 40 calls: input 4,060, output 54,700,
    // cache read 2,716,000, cache write 248,000.
    usage: (i) => ({
      input: 2 + (i % 8 === 0 ? 798 : 0),
      output: 650 + 35 * i,
      cacheRead: 25_000 + 2_200 * (i - 1),
      cacheWrite: 5_900 + (i % 5 === 0 ? 1_500 : 0),
    }),
    // One builder step: a 120-token prompt, 1,200 output and 600 reasoning
    // tokens, and a 20k context growing 1.1k a step.
    builder: { input: 120, output: 1_200, reasoning: 600, cacheBase: 20_000, cacheStep: 1_100, cacheWrite: 0 },
    nudges: [{ at: 815_000, reason: "two builders were still running" }],
    smokeChecks: [
      { at: 480_000, passed: false, durationMs: 9_100 },
      { at: 540_000, passed: true, durationMs: 8_700 },
    ],
    rateFirst: { fiveHour: 0.42, sevenDay: 0.61 },
    rateLast: { fiveHour: 0.45, sevenDay: 0.62 },
    limits: {
      before: { claude: { fiveHour: { pct: 42, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 61, resetsAt: 1_800_600_000_000 } }, go: { rolling: { pct: 55, resetsAt: 1_800_010_000_000 }, weekly: { pct: 30, resetsAt: 1_800_600_000_000 } } },
      after: { claude: { fiveHour: { pct: 46, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 63, resetsAt: 1_800_600_000_000 } }, go: { rolling: { pct: 61, resetsAt: 1_800_010_000_000 }, weekly: { pct: 33, resetsAt: 1_800_600_000_000 } } },
    },
    // message index -> tool overrides that the smoke-test scan must see.
    overrides: {
      10: { tool: "Bash", command: "npm test", output: "fail" },
      20: { tool: "Bash", command: "npm test", output: "pass" },
      23: { tool: "mcp__foreman__merge", taskId: "tmxfi1a2b", output: "pass" },
    },
    apiRetries: 1,
    tasks: [
      { id: "tmxfi1a2b", title: "engine: physics and rules", files: ["src/engine.ts"], steps: 50, startAt: 120_000, question: true, retries: 0, state: "merged" },
      { id: "tmxfi1c3d", title: "render: court and shuttle", files: ["src/render.ts"], steps: 58, startAt: 200_000, question: false, retries: 0, state: "merged" },
      { id: "tmxfi1e4f", title: "play: input, AI, sound", files: ["src/play.ts"], steps: 44, startAt: 300_000, question: false, retries: 0, state: "merged" },
    ],
    transcripts: [],
    agents: {},
    modelUsageAddsBuilders: false,
  },
  {
    id: "20261201-103000-C-c3d4",
    arm: "C",
    pilot: true,
    at: "2026-12-01T10:30:00.000Z",
    sessionId: "b1c2d3e4-0002-4a02-8a02-000000000002",
    wallMs: 960_000, // 16m
    capMs: 2_100_000,
    capHit: false,
    finalResult: true,
    messages: 30,
    turnEnds: [30],
    tools: C1_TOOLS,
    tFirstInLine: false,
    // 30 calls, context 20k to ~100k. Sums: input 5,060, output 39,750,
    // cache read 1,731,000, cache write 156,000.
    usage: (i) => ({
      input: 2 + (i % 6 === 0 ? 1_000 : 0),
      output: 550 + 50 * i,
      cacheRead: 20_000 + 2_600 * (i - 1),
      cacheWrite: 5_000 + (i % 5 === 0 ? 1_000 : 0),
    }),
    nudges: [],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.40, sevenDay: 0.58 },
    rateLast: { fiveHour: 0.45, sevenDay: 0.60 },
    limits: {
      before: { claude: { fiveHour: { pct: 40, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 58, resetsAt: 1_800_600_000_000 } }, go: null },
      after: { claude: { fiveHour: { pct: 45, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 60, resetsAt: 1_800_600_000_000 } }, go: null },
    },
    overrides: {
      3: { tool: "Bash", command: "npm test", output: "fail" },
      15: { tool: "Bash", command: "npm test", output: "pass" },
    },
    tasks: [],
    // Agent call at message index -> when it reported, one of them through a
    // background task-notification instead of a tool_result.
    agents: {
      6: { endAt: 520_000, how: "result", transcript: "bmw4k2x9a", description: "engine" },
      9: { endAt: 400_000, how: "result", transcript: "bp1q8s7zz", description: "render" },
      10: { endAt: 430_000, how: "result", transcript: "b0zz3kd7q", description: "play" },
      13: { endAt: 470_000, how: "notification", transcript: null, description: "tests" },
    },
    // 44, 38 and 34 messages of 2 input, 2,100 output and 4,200 cache write,
    // with the cache read growing 1.7k a message from 20k.
    transcripts: [
      { name: "bmw4k2x9a", messages: 44, input: 2, output: 2_100, cacheReadBase: 20_000, cacheReadStep: 1_700, cacheWrite: 4_200 },
      { name: "bp1q8s7zz", messages: 38, input: 2, output: 2_100, cacheReadBase: 20_000, cacheReadStep: 1_700, cacheWrite: 4_200 },
      { name: "b0zz3kd7q", messages: 34, input: 2, output: 2_100, cacheReadBase: 20_000, cacheReadStep: 1_700, cacheWrite: 4_200 },
    ],
    modelUsageAddsBuilders: true,
  },
  {
    id: "20261201-110000-C-e5f6",
    arm: "C",
    pilot: false,
    at: "2026-12-01T11:00:00.000Z",
    sessionId: "b1c2d3e4-0003-4a03-8a03-000000000003",
    wallMs: 2_100_000, // 35m cap
    capMs: 2_100_000,
    capHit: true,
    finalResult: false,
    messages: 32,
    turnEnds: [32],
    tools: C2_TOOLS,
    tFirstInLine: false,
    // The run that hit the cap: 32 calls. Sums: input 3,664, output 42,960,
    // cache read 1,894,400, cache write 199,500.
    usage: (i) => ({
      input: 2 + (i % 8 === 0 ? 900 : 0),
      output: 600 + 45 * i,
      cacheRead: 22_000 + 2_400 * (i - 1),
      cacheWrite: 6_000 + (i % 6 === 0 ? 1_500 : 0),
    }),
    nudges: [],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.45, sevenDay: 0.60 },
    rateLast: { fiveHour: 0.51, sevenDay: 0.61 },
    limits: {
      before: { claude: { fiveHour: { pct: 45, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 60, resetsAt: 1_800_600_000_000 } }, go: null },
      after: { claude: { fiveHour: { pct: 51, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 61, resetsAt: 1_800_600_000_000 } }, go: null },
    },
    overrides: {
      6: { tool: "Bash", command: "npm test", output: "pass" },
    },
    tasks: [],
    agents: {
      8: { endAt: 1_100_000, how: "result", transcript: "cq7r1m3pb", description: "engine" },
      12: { endAt: 1_000_000, how: "result", transcript: "cw2n5v8tt", description: "render" },
      16: { endAt: 1_400_000, how: "result", transcript: "ce9j4h6xx", description: "play" },
    },
    transcripts: [
      { name: "cq7r1m3pb", messages: 40, input: 2, output: 2_200, cacheReadBase: 20_000, cacheReadStep: 1_700, cacheWrite: 4_000 },
      { name: "cw2n5v8tt", messages: 36, input: 2, output: 2_200, cacheReadBase: 20_000, cacheReadStep: 1_700, cacheWrite: 4_000 },
      { name: "ce9j4h6xx", messages: 32, input: 2, output: 2_200, cacheReadBase: 20_000, cacheReadStep: 1_700, cacheWrite: 4_000 },
    ],
    modelUsageAddsBuilders: false,
  },
  {
    id: "20261201-113000-F-g7h8",
    arm: "F",
    pilot: false,
    at: "2026-12-01T11:30:00.000Z",
    sessionId: "b1c2d3e4-0004-4a04-8a04-000000000004",
    wallMs: 1_260_000, // 21m
    capMs: 2_100_000,
    capHit: false,
    finalResult: true,
    messages: 40,
    turnEnds: [40],
    tools: F2_TOOLS,
    tFirstInLine: true,
    // 40 calls, context 28k to ~115k. Sums: input 8,064, output 58,360,
    // cache read 2,836,000, cache write 246,000.
    usage: (i) => ({
      input: 2 + (i % 5 === 0 ? 998 : 0),
      output: 680 + 38 * i,
      cacheRead: 28_000 + 2_200 * (i - 1),
      cacheWrite: 5_900 + (i % 4 === 0 ? 1_000 : 0),
    }),
    // This run's builders also report the tokens they wrote to the cache.
    builder: { input: 120, output: 1_200, reasoning: 600, cacheBase: 20_000, cacheStep: 1_300, cacheWrite: 500 },
    // Every fifth message wrote a 5-minute cache entry instead of a 1-hour one.
    fiveMinuteEvery: 5,
    nudges: [],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.55, sevenDay: 0.62 },
    rateLast: { fiveHour: 0.59, sevenDay: 0.64 },
    limits: {
      before: { claude: { fiveHour: { pct: 55, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 62, resetsAt: 1_800_600_000_000 } }, go: { rolling: { pct: 40, resetsAt: 1_800_010_000_000 }, weekly: { pct: 33, resetsAt: 1_800_600_000_000 } } },
      after: { claude: { fiveHour: { pct: 59, resetsAt: 1_800_000_000_000 }, sevenDay: { pct: 64, resetsAt: 1_800_600_000_000 } }, go: { rolling: { pct: 47, resetsAt: 1_800_010_000_000 }, weekly: { pct: 35, resetsAt: 1_800_600_000_000 } } },
    },
    overrides: {
      32: { tool: "mcp__foreman__merge", taskId: "tmxfi2g8h", output: "pass" },
    },
    tasks: [
      { id: "tmxfi2a5b", title: "engine: physics and rules", files: ["src/engine.ts"], steps: 32, startAt: 60_000, question: false, retries: 0, state: "merged" },
      { id: "tmxfi2c6d", title: "render: court and shuttle", files: ["src/render.ts"], steps: 40, startAt: 180_000, question: false, retries: 1, state: "merged" },
      { id: "tmxfi2e7f", title: "play: input, AI, sound", files: ["src/play.ts"], steps: 28, startAt: 660_000, question: true, retries: 0, state: "merged" },
      { id: "tmxfi2g8h", title: "tests: visible smoke", files: ["test/game.test.ts"], steps: 26, startAt: 480_000, question: false, retries: 0, state: "merged", passesTests: true },
    ],
    transcripts: [],
    agents: {},
    modelUsageAddsBuilders: false,
  },
];
const STREAM_TEXT = [
  "Owning the court and the shuttle physics.",
  "Checking the service rules against GAME.md.",
  "Updating the scoring module.",
  "Reading the diff before merging.",
  "Running the visible tests.",
  "Waiting for the builder to report.",
];

const TOOL_INPUT = {
  Read: (i) => ({ file_path: `/Users/bench/runs/ws/src/part${1 + (i % 3)}.ts` }),
  Glob: () => ({ pattern: "src/**/*.ts" }),
  Grep: (i) => ({ pattern: "export function", path: `/Users/bench/runs/ws/src` }),
  Bash: () => ({ command: "npx tsc --noEmit", description: "Type-check the project" }),
  Edit: (i) => ({ file_path: `/Users/bench/runs/ws/src/part${1 + (i % 3)}.ts`, old_string: "a", new_string: "b" }),
  Write: (i) => ({ file_path: `/Users/bench/runs/ws/test/game.test.ts`, content: "// smoke test\n" }),
  Agent: (i, run, override) => ({
    description: `build the ${override?.description ?? "part"}`,
    prompt: `Implement ${override?.description ?? "a part"} of the badminton game. File ownership is yours alone.`,
    subagent_type: "general-purpose",
  }),
  "mcp__foreman__delegate": () => ({ tasks: [{ title: "engine", spec: "physics, rules, score" }, { title: "render", spec: "court, shuttle, crowd" }] }),
  "mcp__foreman__wait_any": () => ({ task_ids: ["tmxfi1a2b", "tmxfi1c3d"] }),
  "mcp__foreman__result": (i) => ({ task_id: `tmxfi${i % 2 ? "1a2b" : "1c3d"}` }),
  "mcp__foreman__diff": () => ({ task_id: "tmxfi1a2b" }),
  "mcp__foreman__merge": (i, run, override) => ({ task_id: override?.taskId ?? `tmxfi${run.arm === "F" ? "1a2b" : "2a5b"}` }),
};

const TOOL_RESULT = {
  Read: () => "export function step(dt: number): void {\n  // ...\n}\n",
  Glob: () => "src/engine.ts\nsrc/render.ts\nsrc/play.ts\nsrc/main.ts\n",
  Grep: () => "src/engine.ts:12:export function step(\nsrc/render.ts:8:export function draw(\n",
  Bash: () => "> tsc --noEmit\n(no output)\n",
  Edit: () => "The file /Users/bench/runs/ws/src/part1.ts has been updated.",
  Write: () => "File created successfully.",
  Agent: () => "Agent finished. Wrote its files and reported back.",
  "mcp__foreman__delegate": () => "delegated tmxfi1a2b, tmxfi1c3d",
  "mcp__foreman__wait_any": () => "tmxfi1c3d done: 10 files changed. tmxfi1a2b still running.",
  "mcp__foreman__result": () => "tmxfi1c3d: engine and rules implemented, tests added.",
  "mcp__foreman__diff": () => "diff --stat\n src/engine.ts | 120 ++++++++++\n 1 file changed\n",
  "mcp__foreman__merge": (override) => override?.output === "pass"
    ? "merged tmxfi1a2b\n$ npm test\n# tests 12\n# pass 12\n# fail 0\n"
    : "merge failed: conflict in src/game.ts, ask the builder to rebase",
};

const TEST_FAIL = "# tests 12\n# suites 0\n# pass 9\n# fail 3\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 5120\n";
const TEST_PASS = "# tests 12\n# suites 0\n# pass 12\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 4210\n";
// The builder runs the tests on every step, so its events file gets the short
// summary to keep the fixture small.
const TEST_FAIL_SHORT = "# pass 9\n# fail 3\n";
const TEST_PASS_SHORT = "# pass 12\n# fail 0\n";

function usageOf(run, i) {
  return run.usage(i);
}

// How a message's cache write was billed: Claude Code 2.1.330 writes 1-hour
// entries. A run may mark every nth message as a 5-minute write so the fixture
// covers both price tiers.
function writeSplit(run, cacheWrite, i) {
  if (run.fiveMinuteEvery && i % run.fiveMinuteEvery === 0) return { five: cacheWrite, one: 0 };
  return { five: 0, one: cacheWrite };
}

// Usage one API message reports, exactly as an assistant line carries it.
function messageUsage(usage, split) {
  return {
    input_tokens: usage.input,
    cache_creation_input_tokens: usage.cacheWrite,
    cache_read_input_tokens: usage.cacheRead,
    output_tokens: usage.output,
    cache_creation: {
      ephemeral_1h_input_tokens: split.one,
      ephemeral_5m_input_tokens: split.five,
    },
  };
}

// Cost of one token count at the Claude rates, with the cache-write tiers.
function claudeCost(tokens) {
  const rate5m = CLAUDE.cacheWrite5m ?? CLAUDE.cacheWrite;
  const rate1h = CLAUDE.cacheWrite1h ?? CLAUDE.cacheWrite;
  const five = tokens.five || 0;
  const one = tokens.one || 0;
  const unclassified = Math.max(0, (tokens.cacheWrite || 0) - five - one);
  return (
    (tokens.input || 0) * CLAUDE.input +
    (tokens.output || 0) * CLAUDE.output +
    (tokens.cacheRead || 0) * CLAUDE.cacheRead +
    five * rate5m +
    (one + unclassified) * rate1h
  ) / 1e6;
}

function messageAt(run, i) {
  const span = run.wallMs - 140_000;
  return run.promptAt + 40_000 + Math.round((i - 1) * span / (run.messages - 1));
}

// The orchestrator's stream.jsonl.
function streamLines(run) {
  const rows = [];
  const add = (row, t) => rows.push({ ...row, t });
  const sid = run.sessionId;
  const toolIndexByMessage = new Map();
  let toolNo = 0;
  for (let i = 1; i <= run.messages; i++) {
    if (run.turnEnds.includes(i)) continue;
    toolIndexByMessage.set(i, toolNo++);
  }

  function toolFor(i) {
    const override = run.overrides[i];
    const name = override?.tool ?? run.tools[toolIndexByMessage.get(i)];
    const baseInput = (TOOL_INPUT[name] ?? (() => ({ note: name })))(i, run, override);
    if (override?.command) return { name, input: { ...baseInput, command: override.command } };
    return { name, input: baseInput };
  }

  add({
    type: "system",
    subtype: "init",
    session_id: sid,
    model: "claude-opus-5-5",
    permissionMode: "auto",
    skills: ["foreman", "antialgorithm", "antislop-design", "ste80-humanizer"],
    mcp_servers: [
      { name: "foreman", status: "connected", source: "dynamic" },
      { name: "shared-memory", status: "connected", source: "dynamic" },
    ],
    tools: ["Bash", "Read", "Grep", "Glob", "Edit", "Write", "Agent", "mcp__foreman__delegate", "mcp__foreman__wait_any", "mcp__foreman__result", "mcp__foreman__merge"],
  }, run.promptAt);

  const rateEvent = (windows, at) => add({
    type: "rate_limit_event",
    session_id: sid,
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization: windows.fiveHour, resetsAt: 1_800_000_000 },
        seven_day: { utilization: windows.sevenDay, resetsAt: 1_800_600_000 },
      },
    },
  }, at);
  rateEvent(run.rateFirst, run.promptAt + 1_000);

  // Tokens of the turn in progress and of the turns that ended before it: the
  // result line's modelUsage is the session's cumulative count.
  let turn = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, five: 0, one: 0 };
  let cumulative = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, five: 0, one: 0 };

  for (let i = 1; i <= run.messages; i++) {
    const at = messageAt(run, i);
    const usage = usageOf(run, i);
    const split = writeSplit(run, usage.cacheWrite, i);
    turn.input += usage.input;
    turn.output += usage.output;
    turn.cacheRead += usage.cacheRead;
    turn.cacheWrite += usage.cacheWrite;
    turn.five += split.five;
    turn.one += split.one;
    const msgId = `msg_01Bench${run.arm}${String(i).padStart(3, "0")}`;
    const endsTurn = run.turnEnds.includes(i);
    const tool = endsTurn ? null : toolFor(i);
    const toolId = tool ? `toolu_01Bench${run.arm}${String(i).padStart(3, "0")}` : null;

    const thinking = i % 3 === 0 ? [{ type: "thinking", thinking: "Plan the next step, then act on it." }] : [];
    const text = [{ type: "text", text: STREAM_TEXT[i % STREAM_TEXT.length] }];
    const toolBlock = tool ? [{ type: "tool_use", id: toolId, name: tool.name, input: tool.input }] : [];

    // Message start, the first content delta (the time generation began) and
    // the message edges, as run.mjs keeps them.
    add({
      type: "stream_event",
      session_id: sid,
      event: {
        type: "message_start",
        message: { id: msgId, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], usage: { input_tokens: usage.input, output_tokens: 1 } },
      },
    }, at - 21_000);
    add({
      type: "stream_event",
      session_id: sid,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text[0].text } },
    }, at - 20_000);
    add({ type: "stream_event", session_id: sid, event: { type: "message_delta", delta: { stop_reason: endsTurn ? "end_turn" : "tool_use" } } }, at - 50);
    add({ type: "stream_event", session_id: sid, event: { type: "message_stop" } }, at);

    const message = {
      model: "claude-opus-5-5",
      id: msgId,
      type: "message",
      role: "assistant",
      content: [...thinking, ...text, ...toolBlock],
      stop_reason: endsTurn ? "end_turn" : "tool_use",
      stop_sequence: null,
      usage: messageUsage(usage, split),
    };
    const line = {
      type: "assistant",
      message,
      parent_tool_use_id: null,
      session_id: sid,
      uuid: `a${String(i).padStart(7, "0")}-0000-4000-8000-0000000000${run.arm}`,
      timestamp: iso(at),
      request_id: `req_01Bench${String(i).padStart(4, "0")}`,
      tStart: at - 21_000,
    };
    if (run.tFirstInLine) line.tFirst = at - 20_000;
    add(line, at);

    if (tool) {
      const override = run.overrides[i];
      const agent = run.agents[i];
      const resultAt = at + 2_000;
      const output = override?.output === "fail"
        ? TEST_FAIL
        : override?.output === "pass" && /^bash$|merge/i.test(tool.name)
          ? TEST_PASS
          : (TOOL_RESULT[tool.name] ?? (() => "ok"))(override);
      // A background agent gets no tool_result; its completion arrives later
      // as a task-notification that names the tool call.
      if (agent && agent.how === "notification") {
        add({
          type: "user",
          isMeta: true,
          message: {
            role: "user",
            content: `<task-notification>\n<task-id>bg${String(i).padStart(2, "0")}</task-id>\n<tool-use-id>${toolId}</tool-use-id>\n<status>completed</status>\n<summary>Agent "${agent.description}" completed</summary>\n</task-notification>`,
          },
          session_id: sid,
        }, run.promptAt + agent.endAt);
      } else {
        const endedAt = agent ? run.promptAt + agent.endAt : resultAt;
        add({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: toolId, content: [{ type: "text", text: output }], is_error: false }],
          },
          session_id: sid,
          tool_use_result: { ok: true },
        }, endedAt);
      }
    }

    if (run.turnEnds.includes(i)) {
      for (const key of Object.keys(cumulative)) cumulative[key] += turn[key];
      const usageThisTurn = { ...turn };
      turn = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, five: 0, one: 0 };
      const lastTurn = i === run.messages;
      const resultAt = lastTurn ? run.promptAt + run.wallMs : at + 3_000;
      if (lastTurn && !run.finalResult) continue; // capped before the final result
      add(resultLine(run, cumulative, usageThisTurn), resultAt);
    }
  }

  for (let k = 0; k < (run.apiRetries ?? 0); k++) {
    add({
      type: "system",
      subtype: "api_retry",
      session_id: sid,
      attempt: 2,
      error: { type: "overloaded_error", message: "Overloaded" },
    }, run.promptAt + 400_000 + k * 1_000);
  }

  rateEvent(run.rateLast, run.finalResult ? run.promptAt + run.wallMs : run.promptAt + run.wallMs - 1_000);
  rows.sort((a, b) => a.t - b.t);
  return rows;
}

// A result line. modelUsage is the session's cumulative count up to this turn,
// which for a C run's single turn is the orchestrator plus the subagents. The
// field names are exactly the ones a 2.1.330 result carries; costUSD and
// total_cost_usd are computed from bench/prices.json so collect can check them.
function resultLine(run, cumulative, usageThisTurn) {
  const builders = run.modelUsageAddsBuilders ? builderUsage(run) : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, five: 0, one: 0 };
  const builderCost = run.modelUsageAddsBuilders ? claudeCost(builders) : 0;
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: run.wallMs,
    result: "The game is implemented and the visible tests pass.",
    session_id: run.sessionId,
    // The session's running total up to this turn, as 2.1.330 reports it.
    total_cost_usd: claudeCost(cumulative) + builderCost,
    usage: messageUsage(
      { input: usageThisTurn.input, output: usageThisTurn.output, cacheRead: usageThisTurn.cacheRead, cacheWrite: usageThisTurn.cacheWrite },
      { five: usageThisTurn.five, one: usageThisTurn.one },
    ),
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: cumulative.input + builders.input,
        outputTokens: cumulative.output + builders.output,
        cacheReadInputTokens: cumulative.cacheRead + builders.cacheRead,
        cacheCreationInputTokens: cumulative.cacheWrite + builders.cacheWrite,
        costUSD: claudeCost(cumulative) + builderCost,
        contextWindow: 1_000_000,
      },
    },
    permission_denials: [],
    terminal_reason: "completed",
  };
}

// One subagent message's usage: the context it read, what it wrote, what it
// generated. The read grows with the message index, as a real context does.
function transcriptMessageUsage(spec, index) {
  return {
    input: spec.input,
    output: spec.output,
    cacheRead: spec.cacheReadBase + spec.cacheReadStep * index,
    cacheWrite: spec.cacheWrite,
  };
}

// A C run's subagents write 1-hour cache entries too.
function builderUsage(run) {
  const total = totalTranscriptUsage(run);
  return { ...total, five: 0, one: total.cacheWrite };
}

function totalTranscriptUsage(run) {
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const spec of run.transcripts) {
    for (let m = 0; m < spec.messages; m++) {
      const usage = transcriptMessageUsage(spec, m);
      for (const key of Object.keys(sum)) sum[key] += usage[key];
    }
  }
  return sum;
}

// One builder's events.jsonl: the OpenCode `run --format json` stream, one
// step_finish per model step carrying the step's tokens. A step is 12s: 9s of
// generation (the text part's window, which is what the dashboard counts as
// generation time), then the tool run.
function taskEvents(task, run, runStart) {
  const rows = [];
  const session = `ses_bench_${task.id}`;
  const tokens = run.builder;
  const stepMs = 12_000;
  for (let step = 0; step < task.steps; step++) {
    const start = runStart + task.startAt + step * stepMs;
    const part = (extra) => ({
      sessionID: session,
      messageID: `msg_bench_${task.id}_${step}`,
      ...extra,
    });
    rows.push({
      type: "step_start",
      timestamp: start,
      sessionID: session,
      part: part({ id: `prt_${task.id}_${step}_s`, type: "step-start", snapshot: "0000000000000000000000000000000000000000" }),
    });
    rows.push({
      type: "text",
      timestamp: start + 900,
      sessionID: session,
      part: part({ id: `prt_${task.id}_${step}_t`, type: "text", text: `step ${step + 1}: writing ${task.files[0]}`, time: { start, end: start + 9_000 } }),
    });
    rows.push({
      type: "tool_use",
      timestamp: start + 9_300,
      sessionID: session,
      part: part({
        id: `prt_${task.id}_${step}_u`,
        type: "tool",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "npm test" },
          output: task.passesTests && step === task.steps - 1 ? TEST_PASS_SHORT : TEST_FAIL_SHORT,
          time: { start: start + 9_300, end: start + 9_500 },
        },
      }),
    });
    rows.push({
      type: "step_finish",
      timestamp: start + 10_500,
      sessionID: session,
      part: part({
        id: `prt_${task.id}_${step}_f`,
        type: "step-finish",
        reason: "tool-calls",
        snapshot: "0000000000000000000000000000000000000000",
        cost: (tokens.output + tokens.reasoning + tokens.input) * 0.6 / 1e6,
        tokens: {
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cache: { read: tokens.cacheBase + tokens.cacheStep * step, write: tokens.cacheWrite },
        },
      }),
    });
  }
  return jsonl(rows);
}

// A subagent transcript. Claude Code writes one assistant line per content
// block with the same message id and the same usage, which is what the token
// sum has to dedupe.
function agentTranscript(run, agent, messageIndex) {
  const transcripts = run.transcripts;
  const spec = transcripts.find((t) => t.name === agent.transcript);
  if (!spec) return null;
  const rows = [];
  const sid = run.sessionId;
  const agentId = `a${agent.transcript}`;
  let parent = null;
  rows.push({
    parentUuid: null,
    isSidechain: true,
    agentId,
    type: "user",
    message: { role: "user", content: `Implement the ${agent.description} of the badminton game.` },
    uuid: `u${agent.transcript}00`,
    timestamp: iso(run.promptAt + 30_000),
    sessionId: sid,
  });
  for (let m = 0; m < spec.messages; m++) {
    const at = run.promptAt + 60_000 + m * 20_000;
    const msgId = `msg_${agent.transcript}${String(m).padStart(3, "0")}`;
    const own = transcriptMessageUsage(spec, m);
    const usage = {
      ...messageUsage(own, { five: 0, one: own.cacheWrite }),
      output_tokens_details: { thinking_tokens: 0 },
      service_tier: "standard",
    };
    for (const block of [
      { type: "text", text: `Writing ${agent.description} part ${m + 1}.` },
      { type: "tool_use", id: `toolu_${agent.transcript}${m}`, name: "Write", input: { file_path: `/Users/bench/runs/ws/src/${agent.description}${m}.ts`, content: "// part\n" } },
    ]) {
      rows.push({
        parentUuid: parent,
        isSidechain: true,
        agentId,
        message: {
          model: "claude-opus-5-5",
          id: msgId,
          type: "message",
          role: "assistant",
          content: [block],
          stop_reason: "tool_use",
          usage,
        },
        type: "assistant",
        uuid: `a${agent.transcript}${String(m).padStart(3, "0")}`,
        timestamp: iso(at),
        sessionId: sid,
      });
    }
    parent = `a${agent.transcript}${String(m).padStart(3, "0")}`;
    rows.push({
      parentUuid: parent,
      isSidechain: true,
      agentId,
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${agent.transcript}${m}`, content: "File created successfully." }] },
      uuid: `r${agent.transcript}${String(m).padStart(3, "0")}`,
      timestamp: iso(at + 4_000),
      sessionId: sid,
    });
  }
  return { rows, meta: {
    agentType: "general-purpose",
    isBuiltIn: true,
    description: agent.description,
    toolUseId: `toolu_01Bench${run.arm}${String(messageIndex).padStart(3, "0")}`,
    spawnDepth: 1,
    model: "claude-opus-5-5",
    finished: true,
  } };
}

// The session transcript the harness copies from ~/.claude/projects. collect
// does not read it; it is here so the fixture layout matches a real run.
function sessionTranscript(run, prompt = PROMPT) {
  const rows = [
    {
      parentUuid: null,
      isSidechain: false,
      type: "user",
      message: { role: "user", content: prompt },
      uuid: "s0000000-0000-4000-8000-000000000001",
      timestamp: iso(run.promptAt),
      sessionId: run.sessionId,
    },
  ];
  for (let i = 1; i <= Math.min(3, run.messages); i++) {
    const at = messageAt(run, i);
    rows.push({
      parentUuid: `s0000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      isSidechain: false,
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        id: `msg_01Bench${run.arm}${String(i).padStart(3, "0")}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: STREAM_TEXT[i % STREAM_TEXT.length] }],
        stop_reason: "tool_use",
        usage: {
          input_tokens: usageOf(run, i).input,
          cache_creation_input_tokens: usageOf(run, i).cacheWrite,
          cache_read_input_tokens: usageOf(run, i).cacheRead,
          output_tokens: usageOf(run, i).output,
        },
      },
      uuid: `s0000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`,
      timestamp: iso(at),
      sessionId: run.sessionId,
    });
  }
  return jsonl(rows);
}

function limitsFile(run, which) {
  const side = run.limits[which];
  return json({
    at: which === "before" ? run.promptAt - 20_000 : run.promptAt + run.wallMs + 10_000,
    claude: side.claude,
    go: side.go,
    source: { claude: "probe", go: side.go ? "service" : "none" },
    errors: [],
  });
}

// `task` is written only when the run table names one, so the Shuttle fixture
// stays byte for byte what it was (a run.json without `task` means Shuttle).
function runJSON(run, { prompt = PROMPT, append = APPEND } = {}) {
  const promptAt = run.promptAt;
  return json({
    id: run.id,
    arm: run.arm,
    ...(run.task ? { task: run.task } : {}),
    stretch: false,
    pilot: run.pilot,
    smoke: false,
    dryRun: false,
    claudeVersion: "2.1.330",
    model: "claude-opus-5-5",
    effort: "high",
    command: {
      bin: "claude",
      args: ["-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose", "--model", "claude-opus-5-5", "--effort", "high"],
      cwd: `/Users/bench/runs/${run.id}/ws`,
    },
    prompt,
    appendSystemPrompt: append.replace("{RUN}", run.id),
    startedAt: promptAt - 30_000,
    promptSentAt: promptAt,
    finalResultAt: run.finalResult ? promptAt + run.wallMs : null,
    endedAt: run.capHit ? promptAt + run.wallMs : promptAt + run.wallMs + 5_000,
    capMs: run.capMs,
    capHit: run.capHit,
    exitCode: run.capHit ? null : 0,
    sessionId: run.sessionId,
    nudges: run.nudges.map((nudge) => ({ at: promptAt + nudge.at, reason: nudge.reason })),
    smokeChecks: (run.smokeChecks ?? []).map((check) => ({
      at: promptAt + check.at,
      passed: check.passed,
      durationMs: check.durationMs,
    })),
    foremanTaskIds: run.tasks.map((task) => task.id),
  });
}

function taskFiles(run, task, out = OUT) {
  const dir = path.join(out, "runs", run.id, "raw", "foreman-tasks", task.id);
  const created = run.promptAt + task.startAt - 5_000;
  const end = run.promptAt + task.startAt + (task.steps - 1) * 12_000 + 10_500;
  write(path.join(dir, "meta.json"), json({
    id: task.id,
    title: task.title,
    mode: "build",
    files: task.files,
    test_cmd: "npm test",
    project: `/Users/bench/runs/${run.id}/ws`,
    cwd: `/Users/bench/runs/${run.id}/ws/.foreman/wt/${task.id}`,
    branch: `foreman/${task.id}`,
    base: "0000000000000000000000000000000000000000",
    session: `ses_bench_${task.id}`,
    agent: "builder",
    created: iso(created),
    state: task.state,
    pid: 40000,
    exitReported: true,
    progress: "done",
    exitCode: "0",
    ...(task.retries ? { autoRetries: task.retries } : {}),
  }));
  write(path.join(dir, "events.jsonl"), taskEvents(task, run, run.promptAt));
  write(path.join(dir, "spec.md"), `# ${task.title}\n\nImplement ${task.files.join(", ")} for the badminton game.\n`);
  write(path.join(dir, "done.json"), json({
    summary: `Implemented ${task.files.join(", ")}. Visible tests pass.`,
    risks: "",
    t: iso(end),
  }));
  write(path.join(dir, "exit"), "0");
  if (task.question) {
    write(path.join(dir, "questions", "q04b1c2.json"), json({
      question: "Should the shuttle trail fade over one second or over two?",
      options: ["one second (my default)", "two seconds", "no trail"],
      my_default: "one second",
      t: iso(created + 60_000),
    }));
    write(path.join(dir, "answers", "q04b1c2.json"), json({
      text: "One second. Keep the trail cheap.",
      t: iso(created + 120_000),
    }));
  }
}

export function runFiles(run, { out = OUT, prompt = PROMPT, append = APPEND } = {}) {
  const raw = path.join(out, "runs", run.id, "raw");
  write(path.join(raw, "run.json"), runJSON(run, { prompt, append }));
  write(path.join(raw, "stream.jsonl"), jsonl(streamLines(run)));
  const stdin = [{ type: "user", message: { role: "user", content: prompt }, t: run.promptAt }];
  for (const nudge of run.nudges) {
    stdin.push({
      type: "user",
      message: { role: "user", content: `The job is not done yet: ${nudge.reason}. Keep going until it is.` },
      t: run.promptAt + nudge.at,
    });
  }
  write(path.join(raw, "stdin.jsonl"), jsonl(stdin));
  write(path.join(raw, "stderr.log"), "warning: --include-partial-messages is on; each message arrives in pieces\n");
  write(path.join(raw, "limits-before.json"), limitsFile(run, "before"));
  write(path.join(raw, "limits-after.json"), limitsFile(run, "after"));
  write(path.join(raw, "transcript", `${run.sessionId}.jsonl`), sessionTranscript(run, prompt));
  for (const task of run.tasks) taskFiles(run, task, out);
  for (const [index, agent] of Object.entries(run.agents)) {
    const made = agentTranscript(run, agent, Number(index));
    if (!made) continue;
    const dir = path.join(raw, "transcript", "subagents");
    write(path.join(dir, `agent-${agent.transcript}.jsonl`), jsonl(made.rows));
    write(path.join(dir, `agent-${agent.transcript}.meta.json`), json(made.meta));
  }
}

// Only this file's own folders: runs/<id>/raw/** for the four ids below. The
// rest of the fixture root (schedule.json, judge/, playtest/, runs/<id>/grade/)
// belongs to other parts of the harness and must survive a regeneration.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const run of RUNS) {
    run.promptAt = Date.parse(run.at);
    const raw = path.join(OUT, "runs", run.id, "raw");
    fs.rmSync(raw, { recursive: true, force: true });
    runFiles(run);
  }
  process.stdout.write(`wrote ${RUNS.length} fixture runs of raw logs under ${OUT}/runs\n`);
}
