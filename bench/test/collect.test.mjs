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
  // the later Bash/merge passes do not win.
  assert.equal(m.wall.toFirstSmokePassMs, 540_000);

  // 40 messages: input 2 each, output 40+3i, cacheRead 1000i, cacheWrite 300
  // every 5th. The stream carries no tFirst, so it comes from the deltas:
  // 1500ms per message.
  assert.equal(m.opus.model, "claude-opus-5-5");
  assert.equal(m.opus.calls, 40);
  assert.deepEqual(m.opus.tokens, { input: 80, output: 4_060, cacheRead: 820_000, cacheWrite: 2_400 });
  assert.equal(m.opus.firstCallCacheRead, 1_000);
  near(m.opus.tokPerSec, 4_060 / 60, "opus generation speed");
  // 80 in, 4060 out, 820000 cache read, 2400 cache write at $4/$20/$0.20/$5.
  near(m.opus.costUsd, 0.25752, "opus cost");

  // 3 builders, 24 steps of 1000/100/50/2000/0 tokens.
  assert.equal(m.builders.kind, "deepseek");
  assert.equal(m.builders.count, 3);
  assert.equal(m.builders.peakConcurrency, 3);
  assert.equal(m.process.overConcurrency, false);
  assert.deepEqual(m.builders.tokens, {
    input: 24_000,
    output: 2_400,
    reasoning: 1_200,
    cacheRead: 48_000,
    cacheWrite: 0,
  });
  // 2400 output + 1200 reasoning over 24 steps of 2000ms of generation.
  near(m.builders.tokPerSec, 75, "builder generation speed");
  near(m.builders.costUsd, 0.005904, "builder cost at $0.15/$0.60/$0.003 per MTok");
  assert.equal(m.builders.questions, 1);
  assert.equal(m.builders.retries, 0);
  // modelUsage is a Claude-side cross-check; F builders are DeepSeek.
  assert.deepEqual(m.builders.modelUsageCrossCheck, { reportedByResult: null, fromTranscripts: null, match: null });

  assert.deepEqual(m.totals.tokens, { input: 24_080, output: 6_460, cacheRead: 868_000, cacheWrite: 2_400 });
  near(m.totals.costUsd, 0.263424, "total cost");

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
  assert.equal(m.wall.toFirstSmokePassMs, 480_000);

  assert.equal(m.opus.calls, 30);
  assert.deepEqual(m.opus.tokens, { input: 60, output: 3_660, cacheRead: 930_000, cacheWrite: 2_500 });
  assert.equal(m.opus.firstCallCacheRead, 2_000);
  near(m.opus.tokPerSec, 3_660 / 45, "opus generation speed");

  // Three transcripts (10 x 300/200/1500/100, 8 x 100/400/2000/50,
  // 6 x 0/500/3000/0); each message is written twice, so the sum must dedupe.
  assert.equal(m.builders.kind, "opus-subagent");
  assert.equal(m.builders.count, 4);
  assert.equal(m.builders.peakConcurrency, 4);
  assert.equal(m.process.overConcurrency, true);
  assert.deepEqual(m.builders.tokens, { input: 3_800, output: 8_200, reasoning: 0, cacheRead: 49_000, cacheWrite: 1_400 });
  // Only completion timestamps exist in a transcript, so the speed is null.
  assert.equal(m.builders.tokPerSec, null);
  // The result's modelUsage counts the orchestrator and the three subagents.
  assert.equal(m.builders.modelUsageCrossCheck.match, true);
  assert.deepEqual(m.builders.modelUsageCrossCheck.reportedByResult, { input: 3_800, output: 8_200, cacheRead: 49_000, cacheWrite: 1_400 });
  assert.deepEqual(m.builders.modelUsageCrossCheck.fromTranscripts, { input: 3_800, output: 8_200, reasoning: 0, cacheRead: 49_000, cacheWrite: 1_400 });

  assert.equal(m.limits.go.rolling.delta, null);
  assert.equal(m.limits.go.rolling.before, null);
  assert.deepEqual(m.limits.claude.fiveHour, { before: 40, after: 45, delta: 5 });

  near(m.totals.costUsd, 0.46794, "total cost: Claude rates for both orchestrator and subagents");
  assert.deepEqual(m.flags, ["over-concurrency"]);
});

test("C run at the cap: no final result, no modelUsage, nulls and flags", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, C2);

  // The cap stopped the run mid-turn, so wall time runs to endedAt.
  assert.equal(m.wall.ms, 2_100_000);
  assert.equal(m.wall.capHit, true);
  assert.equal(m.wall.toFirstSmokePassMs, 600_000);
  assert.deepEqual(m.flags, ["cap-hit", "no-final-result"]);

  assert.equal(m.opus.calls, 32);
  assert.deepEqual(m.opus.tokens, { input: 64, output: 3_344, cacheRead: 792_000, cacheWrite: 1_600 });

  assert.equal(m.builders.count, 3);
  assert.equal(m.builders.peakConcurrency, 3);
  assert.deepEqual(m.builders.tokens, { input: 2_500, output: 5_900, reasoning: 0, cacheRead: 18_800, cacheWrite: 0 });
  assert.equal(m.builders.modelUsageCrossCheck.reportedByResult, null);
  assert.equal(m.builders.modelUsageCrossCheck.match, null);
  assert.deepEqual(m.builders.modelUsageCrossCheck.fromTranscripts, { input: 2_500, output: 5_900, reasoning: 0, cacheRead: 18_800, cacheWrite: 0 });

  near(m.totals.costUsd, 0.365296, "total cost");
});

test("F run: the builder's own test run is the first pass when nothing else passes", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, F2);

  assert.equal(m.wall.ms, 1_260_000);
  // The last step of the fourth builder (start +480000, 4 steps of 45s) runs
  // npm test and passes at +617500; no harness smoke check or Bash pass is
  // earlier.
  assert.equal(m.wall.toFirstSmokePassMs, 617_500);
  assert.equal(m.wall.nudges, 0);

  // This run's assistant lines carry tFirst (2s before the line) instead of
  // relying on the stream's deltas.
  assert.deepEqual(m.opus.tokens, { input: 80, output: 3_640, cacheRead: 742_000, cacheWrite: 2_500 });
  near(m.opus.tokPerSec, 3_640 / 80, "opus generation speed");

  assert.equal(m.builders.count, 4);
  assert.equal(m.builders.peakConcurrency, 2);
  assert.deepEqual(m.builders.tokens, { input: 22_000, output: 2_200, reasoning: 1_100, cacheRead: 44_000, cacheWrite: 0 });
  assert.equal(m.builders.questions, 1);
  assert.equal(m.builders.retries, 1);
  assert.equal(m.process.autoRetries, 1);
  assert.deepEqual(m.limits.go.rolling, { before: 40, after: 47, delta: 7 });
  assert.deepEqual(m.limits.go.weekly, { before: 33, after: 35, delta: 2 });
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
  // Everything at $1/MTok and cache reads free: (80 + 4060) Claude plus
  // (24000 + 2400 + 1200) DeepSeek, with reasoning billed as output.
  near(m.totals.costUsd, 0.03174, "total cost under the fake table");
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
    usage.cacheReadInputTokens += 20_000; // 20k more than the transcripts show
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

test("withFirstDeltaTimes fills tFirst from the message start and first delta", () => {
  const raw = [
    JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "msg_a" } }, t: 1_000 }),
    JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }, t: 1_400 }),
    JSON.stringify({ type: "assistant", message: { id: "msg_a", content: [], usage: {} }, t: 2_000 }),
  ].join("\n");
  const out = withFirstDeltaTimes(raw).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(out[2].tFirst, 1_400);
});
