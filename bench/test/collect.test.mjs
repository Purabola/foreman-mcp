// Tests for bench/collect.mjs on the recorded fixture root.
//
// Every number below is a sum of the fixture generator's tables (tokens per
// message, steps per builder task, interval overlaps), so a change in the
// generator or in the metric rule shows up as a failing assert rather than a
// quietly different number. No network: the price table is injected per test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { windowReset } from "../lib/limits.mjs";
import { pairDeltaPct } from "../lib/spread.mjs";
import { buildMetrics, costOf, peakConcurrency, testsPassed, withFirstDeltaTimes } from "../lib/metrics.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.join(HERE, "..");
const COLLECT = path.join(BASE, "collect.mjs");
const FIXTURE = path.join(BASE, "fixtures", "root");

const F1 = "20261201-100000-F-a1b2";
const C1 = "20261201-103000-C-c3d4";
const C2 = "20261201-110000-C-e5f6";
const F2 = "20261201-113000-F-g7h8";

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-collect-"));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function collect(root, { prices } = {}) {
  const args = [COLLECT, "--root", root];
  if (prices) args.push("--prices", prices);
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(result.status, 0, `collect failed: ${result.stderr}`);
  return result.stdout;
}

function metricsOf(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, "runs", id, "metrics.json"), "utf8"));
}

function near(actual, expected, message) {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) < 1e-9,
    `${message}: expected ${expected}, got ${actual}`,
  );
}

test("collect writes one metrics.json per fixture run", (t) => {
  const root = tempRoot(t);
  const stdout = collect(root);
  for (const id of [F1, C1, C2, F2]) {
    assert.ok(stdout.includes(id), `stdout does not mention ${id}`);
    assert.ok(fs.existsSync(path.join(root, "runs", id, "metrics.json")), `no metrics for ${id}`);
  }
});

test("F run: wall time, tokens, builders, limits and cost", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, F1);

  assert.equal(m.id, F1);
  assert.equal(m.arm, "F");
  assert.equal(m.pilot, true);
  assert.equal(m.stretch, false);

  // 19m30s from promptSentAt to the final result event.
  assert.equal(m.wall.ms, 1_170_000);
  assert.equal(m.wall.capHit, false);
  assert.equal(m.wall.nudges, 1);
  // The harness smoke check passed at +9:00; the failing npm test at +4:30 and
  // the later Bash (+9:03) and merge (+10:23) passes do not win.
  assert.equal(m.wall.toFirstSmokePassMs, 540_000);

  // 40 messages; the context grows from 25k to ~110k tokens, so almost every
  // call is a cache read and each new call writes its share of new tokens.
  // The stream carries no tFirst, so it comes from the deltas: 20s of
  // generation per message.
  assert.equal(m.opus.model, "claude-opus-5-5");
  assert.equal(m.opus.calls, 40);
  assert.deepEqual(m.opus.tokens, { input: 4_070, output: 54_700, cacheRead: 2_716_000, cacheWrite: 248_000 });
  assert.equal(m.opus.firstCallCacheRead, 25_000);
  near(m.opus.tokPerSec, 54_700 / (40 * 20), "opus generation speed");
  // 4,070 in, 54,700 out, 2,716,000 cache read, 248,000 cache write, all
  // 1-hour writes at $8/MTok ($4 in, $20 out, $0.20 read).
  near(m.opus.costUsd, 3.63748, "opus cost");
  // The CLI's own number for the session: the last result's running total.
  near(m.opus.costUsdReported, 3.63748, "reported opus cost");
  assert.equal(m.builders.costUsdReported, null, "DeepSeek builders are not in the Claude result");

  // 3 builders of 50, 58 and 44 steps: 120 input and 1,200 output plus 600
  // reasoning tokens a step, reading a 20k context that grows 1.1k a step.
  assert.equal(m.builders.kind, "deepseek");
  assert.equal(m.builders.count, 3);
  assert.equal(m.builders.peakConcurrency, 3);
  assert.equal(m.process.overConcurrency, false);
  assert.deepEqual(m.builders.tokens, {
    input: 18_240,
    output: 182_400,
    reasoning: 91_200,
    cacheRead: 7_246_400,
    cacheWrite: 0,
  });
  // 182,400 output + 91,200 reasoning over 152 steps of 9s of generation.
  near(m.builders.tokPerSec, 200, "builder generation speed");
  near(m.builders.costUsd, 0.1886352, "builder cost at $0.15/$0.60/$0.003 per MTok");
  assert.equal(m.builders.questions, 1);
  assert.equal(m.builders.retries, 0);
  // modelUsage is a Claude-side cross-check; F builders are DeepSeek.
  assert.deepEqual(m.builders.modelUsageCrossCheck, { reportedByResult: null, fromTranscripts: null, match: null });

  assert.deepEqual(m.totals.tokens, { input: 22_310, output: 237_100, cacheRead: 9_962_400, cacheWrite: 248_000 });
  near(m.totals.costUsd, 3.8261152, "total cost");

  assert.deepEqual(m.limits.claude.fiveHour, { before: 42, after: 46, delta: 4 });
  assert.deepEqual(m.limits.claude.sevenDay, { before: 61, after: 63, delta: 2 });
  assert.deepEqual(m.limits.claude.streamFirst, { fiveHour: 42, sevenDay: 61 });
  assert.deepEqual(m.limits.claude.streamLast, { fiveHour: 45, sevenDay: 62 });
  assert.deepEqual(m.limits.go.rolling, { before: 55, after: 61, delta: 6 });
  assert.deepEqual(m.limits.go.weekly, { before: 30, after: 33, delta: 3 });

  assert.equal(m.process.toolCalls, 38);
  assert.deepEqual(m.process.toolCallsByName, {
    Read: 14,
    Grep: 6,
    Bash: 8,
    "mcp__foreman__delegate": 1,
    Glob: 1,
    "mcp__foreman__wait_any": 2,
    "mcp__foreman__result": 3,
    "mcp__foreman__diff": 1,
    "mcp__foreman__merge": 2,
  });
  assert.equal(m.process.builderCount, 3);
  assert.equal(m.process.apiRetries, 1);

  assert.deepEqual(m.prices, { date: "2026-12-08", source: "bench/prices.json" });
  assert.deepEqual(m.flags, []);
});

test("C run: subagent tokens, peak concurrency above 3 and the modelUsage check", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, C1);

  assert.equal(m.arm, "C");
  assert.equal(m.wall.ms, 960_000);
  assert.equal(m.wall.toFirstSmokePassMs, 437_862);

  assert.equal(m.opus.calls, 30);
  assert.deepEqual(m.opus.tokens, { input: 5_060, output: 39_750, cacheRead: 1_731_000, cacheWrite: 156_000 });
  assert.equal(m.opus.firstCallCacheRead, 20_000);
  near(m.opus.tokPerSec, 39_750 / (30 * 20), "opus generation speed");

  // Three transcripts of 44, 38 and 34 messages; each message is written
  // twice, so the sum must dedupe. Every message reads a 20k context that
  // grows 1.7k, writes 4.2k and generates 2,100 tokens.
  assert.equal(m.builders.kind, "opus-subagent");
  assert.equal(m.builders.count, 4);
  assert.equal(m.builders.peakConcurrency, 4);
  assert.equal(m.process.overConcurrency, true);
  assert.deepEqual(m.builders.tokens, { input: 232, output: 243_600, reasoning: 0, cacheRead: 6_077_000, cacheWrite: 487_200 });
  // Only completion timestamps exist in a transcript, so the speed is null.
  assert.equal(m.builders.tokPerSec, null);
  // The result's modelUsage counts the orchestrator and the three subagents.
  assert.equal(m.builders.modelUsageCrossCheck.match, true);
  assert.deepEqual(m.builders.modelUsageCrossCheck.reportedByResult, { input: 232, output: 243_600, cacheRead: 6_077_000, cacheWrite: 487_200 });
  assert.deepEqual(m.builders.modelUsageCrossCheck.fromTranscripts, { input: 232, output: 243_600, reasoning: 0, cacheRead: 6_077_000, cacheWrite: 487_200 });

  assert.equal(m.limits.go.rolling.delta, null);
  assert.equal(m.limits.go.rolling.before, null);
  assert.deepEqual(m.limits.claude.fiveHour, { before: 40, after: 45, delta: 5 });

  assert.deepEqual(m.totals.tokens, { input: 5_292, output: 283_350, cacheRead: 7_808_000, cacheWrite: 643_200 });
  // The subagent tool is called "Task" in 2.1.330; it must count like "Agent".
  assert.deepEqual(m.process.toolCallsByName, {
    Read: 8,
    Grep: 5,
    Bash: 6,
    Glob: 1,
    Task: 4,
    Edit: 3,
    Write: 2,
  });
  assert.equal(m.process.toolCalls, 29);

  near(m.opus.costUsd, 2.40944, "orchestrator cost");
  near(m.builders.costUsd, 9.985928, "subagent cost");
  // total_cost_usd covers the whole session, subagents included.
  near(m.opus.costUsdReported, 12.395368, "reported session cost");
  // modelUsage's costUSD minus the orchestrator's share is the subagents' cost.
  near(m.builders.costUsdReported, 9.985928, "reported subagent cost");
  near(m.totals.costUsd, 12.395368, "total cost: Claude rates for both orchestrator and subagents");
  assert.deepEqual(m.flags, ["over-concurrency"]);
});

test("C run at the cap: no final result, no modelUsage, nulls and flags", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, C2);

  // The cap stopped the run mid-turn, so wall time runs to endedAt.
  assert.equal(m.wall.ms, 2_100_000);
  assert.equal(m.wall.capHit, true);
  assert.equal(m.wall.toFirstSmokePassMs, 358_129);
  assert.deepEqual(m.flags, ["cap-hit", "no-final-result"]);

  assert.equal(m.opus.calls, 32);
  assert.deepEqual(m.opus.tokens, { input: 3_664, output: 42_960, cacheRead: 1_894_400, cacheWrite: 199_500 });

  assert.equal(m.builders.count, 3);
  assert.equal(m.builders.peakConcurrency, 3);
  // This run predates the rename: the same launches arrive as "Agent".
  assert.equal(m.process.toolCallsByName.Agent, 3);
  assert.equal(m.process.toolCallsByName.Task, undefined);
  assert.deepEqual(m.builders.tokens, { input: 216, output: 237_600, reasoning: 0, cacheRead: 5_400_200, cacheWrite: 432_000 });
  assert.equal(m.builders.modelUsageCrossCheck.reportedByResult, null);
  assert.equal(m.builders.modelUsageCrossCheck.match, null);
  assert.deepEqual(m.builders.modelUsageCrossCheck.fromTranscripts, { input: 216, output: 237_600, reasoning: 0, cacheRead: 5_400_200, cacheWrite: 432_000 });

  near(m.opus.costUsd, 2.848736, "orchestrator cost");
  near(m.builders.costUsd, 9.288904, "subagent cost");
  assert.equal(m.opus.costUsdReported, null);
  assert.equal(m.builders.costUsdReported, null);
  near(m.totals.costUsd, 12.13764, "total cost");
});

test("F run: the builder's own test run is the first pass when nothing else passes", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, F2);

  assert.equal(m.wall.ms, 1_260_000);
  // The last step of the fourth builder (start +480000, 26 steps of 12s) runs
  // npm test and passes at +789300; no harness smoke check exists and the
  // merge's passing suite (+946130) is later.
  assert.equal(m.wall.toFirstSmokePassMs, 789_300);
  assert.equal(m.wall.nudges, 0);

  // This run's assistant lines carry tFirst (20s before the line) instead of
  // relying on the stream's deltas.
  assert.deepEqual(m.opus.tokens, { input: 8_064, output: 58_360, cacheRead: 2_836_000, cacheWrite: 246_000 });
  near(m.opus.tokPerSec, 58_360 / (40 * 20), "opus generation speed");

  assert.equal(m.builders.count, 4);
  assert.equal(m.builders.peakConcurrency, 2);
  assert.deepEqual(m.builders.tokens, { input: 15_120, output: 151_200, reasoning: 75_600, cacheRead: 5_092_700, cacheWrite: 63_000 });
  assert.equal(m.builders.questions, 1);
  assert.equal(m.builders.retries, 1);
  assert.equal(m.process.autoRetries, 1);
  assert.deepEqual(m.limits.go.rolling, { before: 40, after: 47, delta: 7 });
  assert.deepEqual(m.limits.go.weekly, { before: 33, after: 35, delta: 2 });
  // Every fifth message wrote a 5-minute cache entry ($5/MTok) instead of a
  // 1-hour one, so 49,200 writes are 5m and 196,800 are 1h.
  near(m.opus.costUsd, 3.587056, "opus cost with a mixed cache-write split");
  near(m.opus.costUsdReported, 3.587056, "reported opus cost");
  near(m.totals.costUsd, 3.7406821, "total cost");
  assert.deepEqual(m.flags, []);
});

test("an injected price table changes the cost and is reported by date", (t) => {
  const root = tempRoot(t);
  const prices = path.join(root, "fake-prices.json");
  fs.writeFileSync(prices, JSON.stringify({
    date: "1999-01-01",
    sources: ["test"],
    models: {
      "claude-opus-5-5": { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      "deepseek-v4.1-flash": { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    },
  }));
  collect(root, { prices });
  const m = metricsOf(root, F1);
  // Everything at $1/MTok and cache reads free: (4,070 + 54,700) Claude plus
  // (18,240 + 182,400 + 91,200) DeepSeek, with reasoning billed as output.
  near(m.totals.costUsd, 0.35061, "total cost under the fake table");
  assert.deepEqual(m.prices, { date: "1999-01-01", source: "bench/prices.json" });
});

test("a modelUsage count that disagrees with the transcripts is flagged", (t) => {
  const root = tempRoot(t);
  const stream = path.join(root, "runs", C1, "raw", "stream.jsonl");
  const lines = fs.readFileSync(stream, "utf8").trim().split("\n");
  const patched = lines.map((line) => {
    const row = JSON.parse(line);
    if (row.type !== "result" || !row.modelUsage) return line;
    const usage = row.modelUsage["claude-opus-5-5"];
    usage.cacheReadInputTokens += 500_000; // far more than the transcripts show
    return JSON.stringify(row);
  });
  fs.writeFileSync(stream, patched.join("\n") + "\n");

  collect(root);
  const m = metricsOf(root, C1);
  assert.equal(m.builders.modelUsageCrossCheck.match, false);
  assert.deepEqual(m.flags, ["modelUsage-mismatch", "over-concurrency"]);
});

test("missing optional parts become nulls plus a flag", (t) => {
  const root = tempRoot(t);
  fs.rmSync(path.join(root, "runs", F1, "raw", "limits-after.json"));
  fs.rmSync(path.join(root, "runs", F1, "raw", "stream.jsonl"));
  collect(root);
  const m = metricsOf(root, F1);
  assert.equal(m.limits.claude.fiveHour.after, null);
  assert.equal(m.limits.claude.fiveHour.delta, null);
  assert.deepEqual(m.flags, ["no-limits-after", "no-stream"]);
  // The run still collects what it can.
  assert.equal(m.wall.ms, 1_170_000);
  assert.equal(m.builders.count, 3);
});

test("a five-hour window that reset during the run has no delta and is flagged", (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "runs", F1, "raw", "limits-after.json");
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  after.claude.fiveHour.pct = 2; // was 42 before the run
  fs.writeFileSync(file, JSON.stringify(after));
  collect(root);
  const m = metricsOf(root, F1);
  assert.deepEqual(m.limits.claude.fiveHour, { before: 42, after: 2, delta: null, reset: true });
  assert.deepEqual(m.limits.claude.sevenDay, { before: 61, after: 63, delta: 2 }, "the other window is untouched");
  assert.ok(m.flags.includes("window-reset"), m.flags.join(","));
});

test("a moved reset time marks a reset even when the percent rose", (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "runs", F1, "raw", "limits-after.json");
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  after.claude.fiveHour.resetsAt += 5 * 3600_000; // a new window
  after.claude.fiveHour.pct = 50;
  fs.writeFileSync(file, JSON.stringify(after));
  collect(root);
  const m = metricsOf(root, F1);
  assert.equal(m.limits.claude.fiveHour.delta, null);
  assert.equal(m.limits.claude.fiveHour.reset, true);
  assert.ok(m.flags.includes("window-reset"));
});

test("windowReset ignores a jitter in the reset time and a rise in the percent", () => {
  assert.equal(windowReset({ pct: 10, resetsAt: 1_000_000 }, { pct: 14, resetsAt: 1_000_900 }), false);
  assert.equal(windowReset({ pct: 34, resetsAt: 1_000_000 }, { pct: 2, resetsAt: 1_000_000 }), true);
  assert.equal(windowReset({ pct: 34, resetsAt: 1_000_000 }, { pct: 36, resetsAt: 1_000_000 + 5 * 3600_000 }), true);
  assert.equal(windowReset(null, { pct: 3, resetsAt: 1 }), false);
  assert.equal(windowReset({ pct: 3 }, { pct: null }), false);
});

test("the spread rule ignores a pair with a reset window", (t) => {
  const root = tempRoot(t);
  const pair = { id: "pair-01", runs: { F: F1, C: C1 } };
  // Untouched fixtures: F1 used 4 points, C1 whatever its own files say.
  const plain = pairDeltaPct(root, pair);
  assert.ok(typeof plain === "number" && plain >= 4, `plain delta ${plain}`);
  const file = path.join(root, "runs", C1, "raw", "limits-after.json");
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  after.claude.fiveHour.pct = 1;
  fs.writeFileSync(file, JSON.stringify(after));
  assert.equal(pairDeltaPct(root, pair), null, "a reset in either run drops the pair");
});

test("collect reads only the run named with --run", (t) => {
  const root = tempRoot(t);
  for (const dir of fs.readdirSync(path.join(root, "runs"))) {
    fs.rmSync(path.join(root, "runs", dir, "metrics.json"), { force: true });
  }
  const result = spawnSync(process.execPath, [COLLECT, "--root", root, "--run", C1], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(root, "runs", C1, "metrics.json")));
  assert.ok(!fs.existsSync(path.join(root, "runs", F1, "metrics.json")));
});

test("collect exits non-zero when run.json cannot be read", (t) => {
  const root = tempRoot(t);
  fs.writeFileSync(path.join(root, "runs", F1, "raw", "run.json"), "{not json");
  const result = spawnSync(process.execPath, [COLLECT, "--root", root, "--run", F1], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot parse/);
});

test("builder questions fall back to the orchestrator's answer calls", () => {
  const run = {
    id: "synthetic-F",
    arm: "F",
    startedAt: 0,
    promptSentAt: 1_000,
    finalResultAt: 2_000,
    endedAt: 2_000,
    foremanTaskIds: ["t1"],
    nudges: [],
    smokeChecks: [],
  };
  const stream = JSON.stringify({
    type: "assistant",
    t: 1_500,
    message: {
      id: "msg_1",
      model: "claude-opus-5-5",
      stop_reason: "tool_use",
      usage: {},
      content: [{ type: "tool_use", id: "toolu_1", name: "mcp__foreman__answer", input: { task_id: "t1", text: "one second" } }],
    },
  });
  const metrics = buildMetrics({ run, streamText: stream + "\n" });
  assert.equal(metrics.builders.questions, 1);
  assert.equal(metrics.builders.count, 0);
  assert.deepEqual(metrics.flags, ["no-foreman-tasks", "no-limits-after", "no-limits-before", "no-prices"]);
});

test("make-raw writes only runs/<id>/raw and leaves the rest of the root alone", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-make-raw-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Files owned by other harness parts.
  fs.mkdirSync(path.join(dir, "judge"), { recursive: true });
  fs.writeFileSync(path.join(dir, "judge", "pair-01.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "schedule.json"), '{"seed":1}\n');
  fs.mkdirSync(path.join(dir, "playtest"), { recursive: true });
  fs.writeFileSync(path.join(dir, "playtest", "pair-01.json"), "{}\n");
  fs.mkdirSync(path.join(dir, "runs", F1, "grade"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", F1, "grade", "grade.json"), '{"runId":"x"}\n');
  // A run that is not one of the fixture ids.
  fs.mkdirSync(path.join(dir, "runs", "20260101-000000-F-zzzz", "raw"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "20260101-000000-F-zzzz", "raw", "keep.txt"), "keep\n");

  const result = spawnSync(process.execPath, [path.join(BASE, "fixtures", "make-raw.mjs"), "--out", dir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);

  assert.equal(fs.readFileSync(path.join(dir, "judge", "pair-01.json"), "utf8"), "{}\n");
  assert.equal(fs.readFileSync(path.join(dir, "schedule.json"), "utf8"), '{"seed":1}\n');
  assert.equal(fs.readFileSync(path.join(dir, "playtest", "pair-01.json"), "utf8"), "{}\n");
  assert.equal(fs.readFileSync(path.join(dir, "runs", F1, "grade", "grade.json"), "utf8"), '{"runId":"x"}\n');
  assert.equal(fs.readFileSync(path.join(dir, "runs", "20260101-000000-F-zzzz", "raw", "keep.txt"), "utf8"), "keep\n");
  // And the raw logs of the four fixture runs are there.
  for (const id of [F1, C1, C2, F2]) {
    assert.ok(fs.existsSync(path.join(dir, "runs", id, "raw", "run.json")), `no raw logs for ${id}`);
  }
});

test("a dry run is skipped when no --run is given", (t) => {
  const root = tempRoot(t);
  for (const dir of fs.readdirSync(path.join(root, "runs"))) {
    fs.rmSync(path.join(root, "runs", dir, "metrics.json"), { force: true });
  }
  const file = path.join(root, "runs", C1, "raw", "run.json");
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...run, dryRun: true }));
  collect(root);
  assert.ok(!fs.existsSync(path.join(root, "runs", C1, "metrics.json")));
  assert.ok(fs.existsSync(path.join(root, "runs", F1, "metrics.json")));
});

test("the fixture's modelUsage carries exactly the recorded field names", () => {
  const stream = path.join(FIXTURE, "runs", F1, "raw", "stream.jsonl");
  const results = fs.readFileSync(stream, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line))
    .filter((row) => row.type === "result");
  assert.ok(results.length >= 1, "no result line in the fixture");
  const usage = results[results.length - 1].modelUsage["claude-opus-5-5"];
  assert.deepEqual(Object.keys(usage).sort(), [
    "cacheCreationInputTokens",
    "cacheReadInputTokens",
    "contextWindow",
    "costUSD",
    "inputTokens",
    "outputTokens",
  ]);
  assert.equal(usage.contextWindow, 1_000_000);
  // And the assistant usage carries the cache_creation split.
  const assistant = fs.readFileSync(stream, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line))
    .find((row) => row.type === "assistant");
  assert.ok(assistant.message.usage.cache_creation, "no usage.cache_creation");
  assert.equal(
    assistant.message.usage.cache_creation.ephemeral_1h_input_tokens
      + assistant.message.usage.cache_creation.ephemeral_5m_input_tokens,
    assistant.message.usage.cache_creation_input_tokens,
  );
});

test("a result whose total_cost_usd disagrees with the tokens is flagged", (t) => {
  const root = tempRoot(t);
  const stream = path.join(root, "runs", F1, "raw", "stream.jsonl");
  const patched = fs.readFileSync(stream, "utf8").trim().split("\n").map((line) => {
    const row = JSON.parse(line);
    if (row.type !== "result") return line;
    row.total_cost_usd = 10; // the running total says $10 against $3.64 priced
    return JSON.stringify(row);
  });
  fs.writeFileSync(stream, patched.join("\n") + "\n");

  collect(root);
  const m = metricsOf(root, F1);
  near(m.opus.costUsd, 3.63748, "our own price");
  near(m.opus.costUsdReported, 10, "the patched result total");
  assert.deepEqual(m.flags, ["cost-mismatch"]);
});

test("cache writes are priced at the 5-minute rate when the usage says so", (t) => {
  const root = tempRoot(t);
  const stream = path.join(root, "runs", F1, "raw", "stream.jsonl");
  const patched = fs.readFileSync(stream, "utf8").trim().split("\n").map((line) => {
    const row = JSON.parse(line);
    const usage = row.type === "assistant" && row.message ? row.message.usage : null;
    if (!usage || !usage.cache_creation) return line;
    usage.cache_creation.ephemeral_5m_input_tokens = usage.cache_creation_input_tokens;
    usage.cache_creation.ephemeral_1h_input_tokens = 0;
    return JSON.stringify(row);
  });
  fs.writeFileSync(stream, patched.join("\n") + "\n");

  collect(root);
  const m = metricsOf(root, F1);
  // 248,000 writes at $5 instead of $8: $3.63748 - $0.744.
  near(m.opus.costUsd, 2.89348, "5-minute cache writes");
  // The result line still reports the 1-hour price, so the two disagree.
  assert.deepEqual(m.flags, ["cost-mismatch"]);
});

test("a smoke run is skipped by default and collected with --run", (t) => {
  const root = tempRoot(t);
  for (const dir of fs.readdirSync(path.join(root, "runs"))) {
    fs.rmSync(path.join(root, "runs", dir, "metrics.json"), { force: true });
  }
  const file = path.join(root, "runs", C1, "raw", "run.json");
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...run, smoke: true }));

  // A launch check (smoke run) is not a benchmark run: no metrics without --run.
  collect(root);
  assert.ok(!fs.existsSync(path.join(root, "runs", C1, "metrics.json")));
  assert.ok(fs.existsSync(path.join(root, "runs", F1, "metrics.json")));
  assert.equal(metricsOf(root, F1).smoke, false);
  assert.equal(metricsOf(root, F1).dryRun, false);

  // Named explicitly, it is collected and says what it is.
  const result = spawnSync(process.execPath, [COLLECT, "--root", root, "--run", C1], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const metrics = metricsOf(root, C1);
  assert.equal(metrics.id, C1);
  assert.equal(metrics.smoke, true);
  assert.equal(metrics.dryRun, false);
});

// ── the small pure rules ──

test("testsPassed reads node:test and Playwright summaries", () => {
  assert.equal(testsPassed("# tests 12\n# pass 12\n# fail 0\n"), true);
  assert.equal(testsPassed("# tests 12\n# pass 9\n# fail 3\n"), false);
  assert.equal(testsPassed("12 passed (3.2s)\n"), true);
  assert.equal(testsPassed("11 passed (3.2s)\n1 failed\n"), false);
  assert.equal(testsPassed("no tests here"), false);
});

test("peakConcurrency closes a run before the next one opens", () => {
  assert.equal(peakConcurrency([{ start: 0, end: 10 }, { start: 10, end: 20 }]), 1);
  assert.equal(peakConcurrency([{ start: 0, end: 10 }, { start: 5, end: 20 }, { start: 6, end: 7 }]), 3);
  assert.equal(peakConcurrency([]), 0);
});

test("costOf bills reasoning as output only when asked", () => {
  const rates = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
  const tokens = { input: 1_000_000, output: 1_000_000, reasoning: 500_000, cacheRead: 0, cacheWrite: 0 };
  near(costOf(tokens, rates, false), 3, "Claude");
  near(costOf(tokens, rates, true), 4, "OpenCode");
  assert.equal(costOf(tokens, { input: 1 }), null);
});

test("costOf prices cache writes by tier and falls back to the 1-hour rate", () => {
  const rates = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8, cacheWrite5m: 5, cacheWrite1h: 8 };
  const base = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 1_000_000 };
  near(costOf({ ...base, cacheWrite5m: 1_000_000 }, rates), 5, "1M 5-minute writes");
  near(costOf({ ...base, cacheWrite1h: 1_000_000 }, rates), 8, "1M 1-hour writes");
  near(costOf(base, rates), 8, "unclassified writes at the 1-hour rate");
  // The recorded 2.1.330 result line: input 2, output 182, cache read 8,086,
  // 7,001 1-hour cache writes = $0.0612732.
  const smoke = { input: 2, output: 182, reasoning: 0, cacheRead: 8_086, cacheWrite: 7_001, cacheWrite1h: 7_001 };
  near(costOf(smoke, rates), 0.0612732, "the smoke run's result line");
});

test("withFirstDeltaTimes fills tFirst from the message start and first delta", () => {
  const raw = [
    JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "msg_a" } }, t: 1_000 }),
    JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }, t: 1_400 }),
    JSON.stringify({ type: "assistant", message: { id: "msg_a", content: [], usage: {} }, t: 2_000 }),
  ].join("\n");
  const out = withFirstDeltaTimes(raw).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(out[2].tFirst, 1_400);
});
