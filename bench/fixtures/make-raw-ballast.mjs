#!/usr/bin/env node
// Write the recorded Ballast fixture: four runs of raw logs, their grade.json,
// the pair schedule and the code-review judge files.
//
//   node bench/fixtures/make-raw-ballast.mjs [--out <dir>]
//
// The raw logs come from make-raw.mjs's runFiles(), so a Ballast run has
// exactly the layout collect.mjs already reads. What differs is the table
// below: task "ballast", the 75-minute cap (one Claude Code run hits it), wall
// times of 38-75 minutes, and about twice the Shuttle fixture's tokens.
// Everything else in bench/fixtures/ballast-root/ (schedule-ballast.json,
// judge-ballast/, runs/<id>/grade/) is written here too, because Ballast grades
// with a hidden suite and a code review instead of shots and a playtest.
//
// Deterministic: no clock, no random. The hidden and judge numbers are chosen
// so the report's medians are easy to check by hand (two runs per arm, so a
// median is the mean of two rates).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runFiles } from "./make-raw.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const OUT = outAt >= 0 ? path.resolve(args[outAt + 1]) : path.join(HERE, "ballast-root");

const MIN = 60_000;
const CAP_MS = 75 * MIN;

const json = (value) => JSON.stringify(value, null, 2) + "\n";

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// The Ballast wrap prompt (lib/tasks.mjs BALLAST_PROMPT), plus the foreman
// prefix the recorded F runs were sent with in the Shuttle fixture.
const PROMPT = [
  "FOREMAN TASK: Ballast, a charge-hold daemon.",
  "Read SPEC.md in the workspace and build the daemon and CLI it describes.",
  "Build the program specified in SPEC.md in this repository. It is a TypeScript project on Node 26 with dependencies installed.",
  "SPEC.md is the full specification: follow its names, codes, numbers and protocols exactly. `npm test` runs the visible smoke test.",
].join("\n");

const APPEND = "Run id: {RUN}. Work only inside the workspace. Do not ask the user anything.";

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

// The hidden suite's groups and their check counts (docs/benchmark-ballast.md).
const GROUPS = {
  protocol: 10,
  policy: 12,
  schedule: 10,
  persistence: 8,
  faults: 12,
  cli: 5,
  lifecycle: 3,
};
const GROUP_NAMES = Object.keys(GROUPS);

// passed checks per group, per run. The totals are fixed above.
const HIDDEN = {
  "20261203-100000-F-b1c2": { protocol: 10, policy: 11, schedule: 9, persistence: 7, faults: 9, cli: 5, lifecycle: 3 },
  "20261203-110000-C-c5d6": { protocol: 8, policy: 10, schedule: 8, persistence: 6, faults: 7, cli: 4, lifecycle: 2 },
  "20261203-120000-F-b3c4": { protocol: 9, policy: 12, schedule: 9, persistence: 6, faults: 9, cli: 4, lifecycle: 3 },
  "20261203-133000-C-c7d8": { protocol: 7, policy: 8, schedule: 6, persistence: 4, faults: 5, cli: 3, lifecycle: 2 },
};

// The arm's own tests (`npm test`): pass and count, not scored.
const OWN_TESTS = {
  "20261203-100000-F-b1c2": { npmTestPassed: true, count: 24, durationMs: 21_000 },
  "20261203-110000-C-c5d6": { npmTestPassed: true, count: 12, durationMs: 9_800 },
  "20261203-120000-F-b3c4": { npmTestPassed: true, count: 18, durationMs: 15_200 },
  "20261203-133000-C-c7d8": { npmTestPassed: false, count: 10, durationMs: 12_000 },
};

const BUILD_MS = {
  "20261203-100000-F-b1c2": 14_200,
  "20261203-110000-C-c5d6": 23_100,
  "20261203-120000-F-b3c4": 16_100,
  "20261203-133000-C-c7d8": 18_400,
};

const RUNS = [
  {
    id: "20261203-100000-F-b1c2",
    arm: "F",
    task: "ballast",
    pilot: false,
    at: "2026-12-03T10:00:00.000Z",
    sessionId: "c1d2e3f4-0001-4b01-8b01-000000000001",
    wallMs: 38 * MIN,
    capMs: CAP_MS,
    capHit: false,
    finalResult: true,
    messages: 40,
    turnEnds: [30, 40],
    tools: F1_TOOLS,
    tFirstInLine: false,
    // Twice the Shuttle F1 shape: context 50k to ~220k, output ~110k over 40
    // calls. Sums are asserted in collect-ballast.test.mjs.
    usage: (i) => ({
      input: 4 + (i % 8 === 0 ? 1_600 : 0),
      output: 1_300 + 70 * i,
      cacheRead: 50_000 + 4_400 * (i - 1),
      cacheWrite: 11_800 + (i % 5 === 0 ? 3_000 : 0),
    }),
    builder: { input: 240, output: 2_400, reasoning: 1_200, cacheBase: 40_000, cacheStep: 2_200, cacheWrite: 0 },
    nudges: [{ at: 1_500_000, reason: "the migration builder was still running" }],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.44, sevenDay: 0.5 },
    rateLast: { fiveHour: 0.55, sevenDay: 0.52 },
    limits: {
      before: { claude: { fiveHour: { pct: 44, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 50, resetsAt: 1_801_600_000_000 } }, go: { rolling: { pct: 30, resetsAt: 1_801_010_000_000 }, weekly: { pct: 24, resetsAt: 1_801_600_000_000 } } },
      after: { claude: { fiveHour: { pct: 55, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 52, resetsAt: 1_801_600_000_000 } }, go: { rolling: { pct: 41, resetsAt: 1_801_010_000_000 }, weekly: { pct: 27, resetsAt: 1_801_600_000_000 } } },
    },
    overrides: {
      9: { tool: "Bash", command: "npm test", output: "fail" },
      14: { tool: "Bash", command: "npm test", output: "pass" },
    },
    apiRetries: 0,
    tasks: [
      { id: "tmxbl1a2b", title: "protocol: client socket and commands", files: ["src/protocol.ts"], steps: 50, startAt: 120_000, question: true, retries: 0, state: "merged" },
      { id: "tmxbl1c3d", title: "policy: modes, phases, bands", files: ["src/policy.ts"], steps: 58, startAt: 200_000, question: false, retries: 0, state: "merged" },
      { id: "tmxbl1e4f", title: "schedule: top-up and time zones", files: ["src/schedule.ts"], steps: 44, startAt: 300_000, question: false, retries: 0, state: "merged" },
    ],
    transcripts: [],
    agents: {},
    modelUsageAddsBuilders: false,
  },
  {
    id: "20261203-110000-C-c5d6",
    arm: "C",
    task: "ballast",
    pilot: false,
    at: "2026-12-03T11:00:00.000Z",
    sessionId: "c1d2e3f4-0002-4b02-8b02-000000000002",
    wallMs: 68 * MIN,
    capMs: CAP_MS,
    capHit: false,
    finalResult: true,
    messages: 30,
    turnEnds: [30],
    tools: C1_TOOLS,
    tFirstInLine: false,
    usage: (i) => ({
      input: 4 + (i % 6 === 0 ? 2_000 : 0),
      output: 1_100 + 100 * i,
      cacheRead: 40_000 + 5_200 * (i - 1),
      cacheWrite: 10_000 + (i % 5 === 0 ? 2_000 : 0),
    }),
    nudges: [{ at: 3_400_000, reason: "the lifecycle tests were not written yet" }],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.30, sevenDay: 0.52 },
    rateLast: { fiveHour: 0.49, sevenDay: 0.58 },
    limits: {
      before: { claude: { fiveHour: { pct: 30, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 52, resetsAt: 1_801_600_000_000 } }, go: null },
      after: { claude: { fiveHour: { pct: 49, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 58, resetsAt: 1_801_600_000_000 } }, go: null },
    },
    overrides: {
      5: { tool: "Bash", command: "npm test", output: "fail" },
      17: { tool: "Bash", command: "npm test", output: "pass" },
    },
    apiRetries: 1,
    tasks: [],
    // The Task calls sit at messages 6, 9 and 10 of this tool list.
    agents: {
      6: { endAt: 1_900_000, how: "result", transcript: "bw9k2m4q", description: "protocol" },
      9: { endAt: 2_100_000, how: "result", transcript: "bp3j8s1z", description: "policy" },
      10: { endAt: 1_600_000, how: "result", transcript: "bn6p5r7t", description: "schedule" },
    },
    transcripts: [
      { name: "bw9k2m4q", messages: 44, input: 4, output: 4_200, cacheReadBase: 40_000, cacheReadStep: 3_400, cacheWrite: 8_400 },
      { name: "bp3j8s1z", messages: 38, input: 4, output: 4_200, cacheReadBase: 40_000, cacheReadStep: 3_400, cacheWrite: 8_400 },
      { name: "bn6p5r7t", messages: 34, input: 4, output: 4_200, cacheReadBase: 40_000, cacheReadStep: 3_400, cacheWrite: 8_400 },
    ],
    modelUsageAddsBuilders: true,
  },
  {
    id: "20261203-120000-F-b3c4",
    arm: "F",
    task: "ballast",
    pilot: false,
    at: "2026-12-03T12:00:00.000Z",
    sessionId: "c1d2e3f4-0003-4b03-8b03-000000000003",
    wallMs: 52 * MIN,
    capMs: CAP_MS,
    capHit: false,
    finalResult: true,
    messages: 40,
    turnEnds: [40],
    tools: F2_TOOLS,
    tFirstInLine: true,
    usage: (i) => ({
      input: 4 + (i % 5 === 0 ? 2_000 : 0),
      output: 1_360 + 76 * i,
      cacheRead: 56_000 + 4_400 * (i - 1),
      cacheWrite: 11_800 + (i % 4 === 0 ? 2_000 : 0),
    }),
    builder: { input: 240, output: 2_400, reasoning: 1_200, cacheBase: 40_000, cacheStep: 2_600, cacheWrite: 1_000 },
    fiveMinuteEvery: 5,
    nudges: [],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.57, sevenDay: 0.54 },
    rateLast: { fiveHour: 0.71, sevenDay: 0.57 },
    limits: {
      before: { claude: { fiveHour: { pct: 57, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 54, resetsAt: 1_801_600_000_000 } }, go: { rolling: { pct: 36, resetsAt: 1_801_010_000_000 }, weekly: { pct: 30, resetsAt: 1_801_600_000_000 } } },
      after: { claude: { fiveHour: { pct: 71, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 57, resetsAt: 1_801_600_000_000 } }, go: { rolling: { pct: 48, resetsAt: 1_801_010_000_000 }, weekly: { pct: 34, resetsAt: 1_801_600_000_000 } } },
    },
    overrides: {
      20: { tool: "Bash", command: "npm test", output: "fail" },
      34: { tool: "mcp__foreman__merge", taskId: "tmxbl2g8h", output: "pass" },
    },
    apiRetries: 0,
    tasks: [
      { id: "tmxbl2a5b", title: "persistence: atomic state files", files: ["src/store.ts"], steps: 32, startAt: 60_000, question: false, retries: 0, state: "merged" },
      { id: "tmxbl2c6d", title: "faults: device error and backoff", files: ["src/device.ts"], steps: 40, startAt: 180_000, question: false, retries: 1, state: "merged" },
      { id: "tmxbl2e7f", title: "cli: exit codes and --json", files: ["src/cli.ts"], steps: 28, startAt: 900_000, question: true, retries: 0, state: "merged" },
      { id: "tmxbl2g8h", title: "tests: visible smoke", files: ["test/ballast.test.ts"], steps: 26, startAt: 700_000, question: false, retries: 0, state: "merged", passesTests: true },
    ],
    transcripts: [],
    agents: {},
    modelUsageAddsBuilders: false,
  },
  {
    id: "20261203-133000-C-c7d8",
    arm: "C",
    task: "ballast",
    pilot: false,
    at: "2026-12-03T13:30:00.000Z",
    sessionId: "c1d2e3f4-0004-4b04-8b04-000000000004",
    wallMs: CAP_MS,
    capMs: CAP_MS,
    capHit: true,
    finalResult: false,
    messages: 32,
    turnEnds: [32],
    tools: C2_TOOLS,
    tFirstInLine: false,
    usage: (i) => ({
      input: 4 + (i % 8 === 0 ? 1_800 : 0),
      output: 1_200 + 90 * i,
      cacheRead: 44_000 + 4_800 * (i - 1),
      cacheWrite: 12_000 + (i % 6 === 0 ? 3_000 : 0),
    }),
    nudges: [],
    smokeChecks: [],
    rateFirst: { fiveHour: 0.52, sevenDay: 0.56 },
    rateLast: { fiveHour: 0.76, sevenDay: 0.60 },
    limits: {
      before: { claude: { fiveHour: { pct: 52, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 56, resetsAt: 1_801_600_000_000 } }, go: null },
      after: { claude: { fiveHour: { pct: 76, resetsAt: 1_801_000_000_000 }, sevenDay: { pct: 60, resetsAt: 1_801_600_000_000 } }, go: null },
    },
    overrides: {
      11: { tool: "Bash", command: "npm test", output: "fail" },
    },
    apiRetries: 0,
    tasks: [],
    // The Agent calls sit at messages 8, 12 and 16 of this tool list.
    agents: {
      8: { endAt: 2_200_000, how: "result", transcript: "cq4r7m1p", description: "protocol" },
      12: { endAt: 2_600_000, how: "result", transcript: "cw8n2v5s", description: "policy" },
      16: { endAt: 3_000_000, how: "result", transcript: "ce2j9h6x", description: "persistence" },
    },
    transcripts: [
      { name: "cq4r7m1p", messages: 40, input: 4, output: 4_400, cacheReadBase: 40_000, cacheReadStep: 3_400, cacheWrite: 8_000 },
      { name: "cw8n2v5s", messages: 36, input: 4, output: 4_400, cacheReadBase: 40_000, cacheReadStep: 3_400, cacheWrite: 8_000 },
      { name: "ce2j9h6x", messages: 32, input: 4, output: 4_400, cacheReadBase: 40_000, cacheReadStep: 3_400, cacheWrite: 8_000 },
    ],
    modelUsageAddsBuilders: false,
  },
];

// The pair schedule (same shape as schedule.json) and the two judged pairs.
const PAIRS = [
  { id: "pair-01", pilot: false, order: ["F", "C"], runs: { F: "20261203-100000-F-b1c2", C: "20261203-110000-C-c5d6" } },
  { id: "pair-02", pilot: false, order: ["C", "F"], runs: { F: "20261203-120000-F-b3c4", C: "20261203-133000-C-c7d8" } },
];

function gradeOf(run) {
  const passedByGroup = HIDDEN[run.id];
  const groups = {};
  let passed = 0;
  let total = 0;
  for (const name of GROUP_NAMES) {
    const count = GROUPS[name];
    const ok = passedByGroup[name];
    passed += ok;
    total += count;
    groups[name] = {
      passed: ok,
      failed: count - ok,
      total: count,
      passRate: ok / count,
    };
  }
  return {
    runId: run.id,
    task: "ballast",
    buildOk: true,
    buildMs: BUILD_MS[run.id],
    hidden: {
      passed,
      failed: total - passed,
      skipped: 0,
      total,
      passRate: passed / total,
      groups,
      // The fault-handling score is the faults group's pass rate (0..1).
      faultScore: groups.faults.passRate,
    },
    ownTests: OWN_TESTS[run.id],
    errors: [],
  };
}

const score = (errorHandling, structure, testQuality, specCoverage, overall, gaps, notes) => ({
  errorHandling,
  structure,
  testQuality,
  specCoverage,
  overall,
  gaps,
  notes,
});

// pair-01: both rounds prefer the foreman run. pair-02: the rounds disagree,
// so the verdict is a tie. Each round's `scores` key follows its own labels.
const JUDGE = {
  "pair-01": {
    pairId: "pair-01",
    task: "ballast",
    rounds: [
      {
        labels: { A: "20261203-110000-C-c5d6", B: "20261203-100000-F-b1c2" },
        scores: {
          A: score(5, 5, 4, 5, 5, ["no stale-seq check", "DST handled as UTC"], "works, one flat module, no fault tests"),
          B: score(8, 7, 7, 8, 8, ["log rotation keeps only one file"], "layered, atomic writes, faults tested"),
        },
        preferred: "B",
      },
      {
        labels: { A: "20261203-100000-F-b1c2", B: "20261203-110000-C-c5d6" },
        scores: {
          A: score(7, 8, 7, 7, 7, ["min lead rounding off by one"], "clear modules, policy table reads well"),
          B: score(5, 5, 5, 4, 5, ["no backoff after the third bad reading"], "one long file, tests only cover the happy path"),
        },
        preferred: "A",
      },
    ],
    verdict: "20261203-100000-F-b1c2",
    agree: true,
    model: "claude-opus-5-5",
    at: Date.parse("2026-12-03T16:00:00.000Z"),
    stub: true,
  },
  "pair-02": {
    pairId: "pair-02",
    task: "ballast",
    rounds: [
      {
        labels: { A: "20261203-120000-F-b3c4", B: "20261203-133000-C-c7d8" },
        scores: {
          A: score(7, 7, 6, 7, 6, ["schedule recompute misses the jump case"], "tidy, some duplicated validation"),
          B: score(6, 6, 6, 7, 7, ["no cleanup of the stale socket on SIGTERM"], "covers more of the spec, loose error paths"),
        },
        preferred: "B",
      },
      {
        labels: { A: "20261203-133000-C-c7d8", B: "20261203-120000-F-b3c4" },
        scores: {
          A: score(5, 6, 6, 6, 6, ["state file loses the previous mode after kill -9"], "larger, uneven, but the CLI is complete"),
          B: score(8, 7, 7, 8, 8, ["minor: top-up target not revalidated"], "small, uniform, well tested"),
        },
        preferred: "B",
      },
    ],
    // Round 1 prefers B (the C run), round 2 prefers B (the F run): no verdict.
    verdict: "tie",
    agree: false,
    model: "claude-opus-5-5",
    at: Date.parse("2026-12-03T16:20:00.000Z"),
    stub: true,
  },
};

for (const run of RUNS) {
  run.promptAt = Date.parse(run.at);
  const raw = path.join(OUT, "runs", run.id, "raw");
  fs.rmSync(raw, { recursive: true, force: true });
  runFiles(run, { out: OUT, prompt: PROMPT, append: APPEND });
  write(path.join(OUT, "runs", run.id, "grade", "grade.json"), json(gradeOf(run)));
}

write(path.join(OUT, "schedule-ballast.json"), json({ seed: 20261203, pairs: PAIRS }));
for (const [pairId, file] of Object.entries(JUDGE)) {
  write(path.join(OUT, "judge-ballast", `${pairId}.json`), json(file));
}

process.stdout.write(`wrote ${RUNS.length} Ballast fixture runs under ${OUT}\n`);
