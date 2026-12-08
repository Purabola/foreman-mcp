// Tests for bench/report.mjs: medians and ratios from the report-sample
// fixture, bootstrap determinism, missing grade/judge/playtest data, pilot
// filtering, and the rendered 1600x1000 report.png.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { buildResults } from "../lib/report/data.mjs";
import { renderReportHtml } from "../lib/report/render.mjs";
import { median, ratioOfMedians } from "../lib/report/stats.mjs";

const run = promisify(execFile);
const BENCH = dirname(dirname(fileURLToPath(import.meta.url)));
const SAMPLE = join(BENCH, "fixtures", "report-sample");

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "report-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
}

async function sampleMetrics(runId) {
  return JSON.parse(await readFile(join(SAMPLE, "runs", runId, "metrics.json"), "utf8"));
}

const closeTo = (actual, expected, epsilon = 1e-9) =>
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );

test("report-sample: per-arm medians and ranges", async () => {
  const { results } = await buildResults({ root: SAMPLE, benchDir: BENCH });
  const { F, C } = results.arms;

  assert.equal(F.n, 5);
  assert.equal(C.n, 5);
  assert.equal(results.runs.length, 10);

  // Wall time: F 14, 18, 22, 24, 21 min; C 15, 22, 35 (cap), 25, 28 min.
  assert.deepEqual(F.wallMs, { median: 1_260_000, min: 840_000, max: 1_440_000 });
  assert.deepEqual(C.wallMs, { median: 1_500_000, min: 900_000, max: 2_100_000 });

  // Cost: F 3.2, 4.5, 5.1, 7.9, 6.3; C 10.4, 15.2, 24.8, 18.6, 21.0.
  assert.deepEqual(F.costUsd, { median: 5.1, min: 3.2, max: 7.9 });
  assert.deepEqual(C.costUsd, { median: 18.6, min: 10.4, max: 24.8 });

  // Claude limits used: F 5h 6, 9, 11, 13, 10 -> 10; weekly 2, 3, 3, 4, 3 -> 3.
  assert.deepEqual(F.claude5hDelta, { median: 10, min: 6, max: 13 });
  assert.deepEqual(F.claude7dDelta, { median: 3, min: 2, max: 4 });
  assert.deepEqual(C.claude5hDelta, { median: 16, min: 12, max: 20 });
  assert.deepEqual(C.claude7dDelta, { median: 5, min: 4, max: 7 });
  // Arm C never spends Go: all deltas are zero.
  assert.deepEqual(C.goRollingDelta, { median: 0, min: 0, max: 0 });
  assert.deepEqual(C.goWeeklyDelta, { median: 0, min: 0, max: 0 });

  // grade.json stores passRate as a fraction; results.json carries percents.
  // C hidden: 70, 76, 72, 78, 74 -> sorted 70, 72, 74, 76, 78 -> 74.
  assert.deepEqual(F.hiddenPassRate, { median: 84, min: 72, max: 95 });
  assert.deepEqual(C.hiddenPassRate, { median: 74, min: 70, max: 78 });

  assert.deepEqual(F.judgeOverall, { median: 7, min: 6, max: 8 });
  assert.deepEqual(C.judgeOverall, { median: 5, min: 4, max: 6 });
  assert.deepEqual(F.playtestFeel, { median: 7, min: 6, max: 8 });
  assert.deepEqual(C.playtestFeel, { median: 5, min: 3, max: 7 });

  // Token medians, orchestrator and builders.
  assert.deepEqual(F.tokens.orchestrator, {
    input: 164_000,
    output: 44_000,
    cacheRead: 6_800_000,
    cacheWrite: 430_000,
  });
  assert.deepEqual(F.tokens.builders, {
    input: 940_000,
    output: 330_000,
    cacheRead: 1_330_000,
    cacheWrite: 0,
  });
  assert.deepEqual(C.tokens.orchestrator, {
    input: 430_000,
    output: 185_000,
    cacheRead: 34_000_000,
    cacheWrite: 2_550_000,
  });
});

test("report-sample: ratios are foreman over Claude Code medians", async () => {
  const { results } = await buildResults({ root: SAMPLE, benchDir: BENCH });
  const { ratios } = results;

  closeTo(ratios.time.value, 1_260_000 / 1_500_000); // 0.84
  closeTo(ratios.cost.value, 5.1 / 18.6);
  closeTo(ratios.claudeLimit.value, 10 / 16); // 0.625
  closeTo(ratios.hidden.value, 84 / 74);

  for (const [name, ratio] of Object.entries(ratios)) {
    assert.ok(ratio.lo <= ratio.value + 1e-9, `${name}: lo ${ratio.lo} > value ${ratio.value}`);
    assert.ok(ratio.hi >= ratio.value - 1e-9, `${name}: hi ${ratio.hi} < value ${ratio.value}`);
  }
});

test("bootstrap intervals are deterministic and reproducible", async () => {
  const first = await buildResults({ root: SAMPLE, benchDir: BENCH });
  const second = await buildResults({ root: SAMPLE, benchDir: BENCH });
  assert.deepEqual(first.results.ratios, second.results.ratios);

  const a = [10, 20, 30, 40, 50];
  const b = [20, 40, 60, 80, 100];
  assert.deepEqual(ratioOfMedians(a, b), ratioOfMedians(a, b));
  const spread = ratioOfMedians(a, b);
  assert.ok(spread.lo < spread.value && spread.value < spread.hi, "resampling gives a real range");

  // Constant arms resample to themselves, so the interval is a point.
  assert.deepEqual(ratioOfMedians([40, 40, 40], [80, 80, 80]), { value: 0.5, lo: 0.5, hi: 0.5 });

  // One value per arm: no resampling, the range collapses onto the value.
  assert.deepEqual(ratioOfMedians([4], [8]), { value: 0.5, lo: 0.5, hi: 0.5 });

  // No data: null, never NaN or a throw.
  assert.deepEqual(ratioOfMedians([], [1, 2]), { value: null, lo: null, hi: null });
});

test("missing grade, judge and playtest data give null, not a crash", async (t) => {
  const root = await tempDir(t);
  const runId = "20261201-100000-F-f1a2";
  await writeJson(join(root, "runs", runId, "metrics.json"), await sampleMetrics(runId));
  await writeJson(join(root, "schedule.json"), {
    seed: 1,
    pairs: [{ id: "pair-01", pilot: false, order: ["F", "C"], runs: { F: runId, C: null } }],
  });

  const { results } = await buildResults({ root, benchDir: BENCH });
  assert.equal(results.runs.length, 1);
  const solo = results.runs[0];
  assert.equal(solo.pairId, "pair-01");
  assert.equal(solo.hiddenPassRate, null);
  assert.equal(solo.judge, null);
  assert.equal(solo.playtest, null);
  assert.deepEqual(results.arms.F.judgeOverall, { median: null, min: null, max: null });
  assert.deepEqual(results.ratios.hidden, { value: null, lo: null, hi: null });
  assert.equal(median([]), null);
});

test("pilot and dry runs stay out unless includePilot is set", async (t) => {
  const root = await tempDir(t);
  const scored = await sampleMetrics("20261201-100000-F-f1a2");
  const pilot = { ...(await sampleMetrics("20261201-103000-F-f3b4")), pilot: true };
  const dry = { ...(await sampleMetrics("20261201-110000-C-c1a2")), id: "dry-20261201-110000-C-c1a2" };

  await writeJson(join(root, "schedule.json"), { seed: 1, pairs: [] });
  await writeJson(join(root, "runs", scored.id, "metrics.json"), scored);
  await writeJson(join(root, "runs", pilot.id, "metrics.json"), pilot);
  await writeJson(join(root, "runs", dry.id, "metrics.json"), dry);

  const scoredOnly = await buildResults({ root, benchDir: BENCH });
  assert.deepEqual(
    scoredOnly.results.runs.map((entry) => entry.id),
    [scored.id],
  );
  assert.equal(scoredOnly.warnings.length, 2);

  const withPilot = await buildResults({ root, benchDir: BENCH, includePilot: true });
  assert.equal(withPilot.results.runs.length, 3);
});

test("bench/prices.json is carried into results.json and the footnote", async (t) => {
  const benchDir = await tempDir(t);
  await writeJson(join(benchDir, "prices.json"), {
    date: "2026-12-08",
    sources: ["https://models.dev/", "https://www.anthropic.com/pricing"],
    models: {
      "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      "deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    },
  });

  const { results } = await buildResults({ root: SAMPLE, benchDir });
  assert.equal(results.prices.date, "2026-12-08");
  assert.equal(results.prices.table.models["claude-opus-5-5"].output, 20);

  const html = renderReportHtml(results);
  assert.ok(html.includes("USD per Mtok"), "footnote names the price table");
  assert.ok(html.includes("deepseek-v4.1-flash"));
  assert.ok(html.includes("models.dev"));
});

test("CLI renders a 1600x1000 report.png next to results.json", async (t) => {
  const out = join(await tempDir(t), "out");
  const { stdout } = await run(
    process.execPath,
    [join(BENCH, "report.mjs"), "--root", SAMPLE, "--out", out],
    { cwd: BENCH },
  );
  assert.match(stdout, /wrote .*results\.json/);

  const results = JSON.parse(await readFile(join(out, "results.json"), "utf8"));
  assert.equal(results.runs.length, 10);
  assert.ok(!Number.isNaN(Date.parse(results.generatedAt)));
  assert.equal(results.root, SAMPLE);
  assert.ok((await readFile(join(out, "report.html"), "utf8")).includes("<svg"));

  const png = await readFile(join(out, "report.png"));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(png.readUInt32BE(16), 1600, "PNG width");
  assert.equal(png.readUInt32BE(20), 1000, "PNG height");
  assert.ok(png.length > 20_000, "report.png should not be an empty image");
});
