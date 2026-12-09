// Tests for bench/report.mjs on the recorded Ballast fixture: the numbers in
// results.json (per-group medians, fault score, code-review verdicts, own test
// counts) are computed by hand from bench/fixtures/make-raw-ballast.mjs, and
// the CLI must render a 1600x1000 report.png from them. Shuttle and Ballast
// runs share one root, so --task must keep them apart.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildResults } from "../lib/report/data.mjs";
import { renderReportHtml } from "../lib/report/render.mjs";

const BENCH = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPORT = path.join(BENCH, "report.mjs");
const COLLECT = path.join(BENCH, "collect.mjs");
const FIXTURE = path.join(BENCH, "fixtures", "ballast-root");
const SAMPLE = path.join(BENCH, "fixtures", "report-sample");

const F1 = "20261203-100000-F-b1c2";
const C1 = "20261203-110000-C-c5d6";
const F2 = "20261203-120000-F-b3c4";
const C2 = "20261203-133000-C-c7d8";
const SHUTTLE_RUN = "20261201-100000-F-f1a2";

const closeTo = (actual, expected, message, epsilon = 1e-9) =>
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) <= epsilon,
    `${message}: expected ${expected}, got ${actual}`,
  );

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ballast-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A temp copy of the fixture with its metrics.json collected by collect.mjs. */
function collectedRoot(t) {
  const root = tempDir(t);
  fs.cpSync(FIXTURE, root, { recursive: true });
  const result = spawnSync(process.execPath, [COLLECT, "--root", root, "--task", "ballast"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return root;
}

/** The same root with one recorded Shuttle run dropped in beside the Ballast ones. */
function mixedRoot(t) {
  const root = collectedRoot(t);
  const dir = path.join(root, "runs", SHUTTLE_RUN);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(SAMPLE, "runs", SHUTTLE_RUN, "metrics.json"), path.join(dir, "metrics.json"));
  return root;
}

test("ballast results: task, per-run hidden groups, fault score, own tests, code review", async (t) => {
  const root = collectedRoot(t);
  const { results } = await buildResults({ root, benchDir: BENCH, task: "ballast" });

  assert.equal(results.task, "ballast");
  assert.deepEqual(
    results.runs.map((run) => run.id),
    [F1, C1, F2, C2],
  );
  const byId = Object.fromEntries(results.runs.map((run) => [run.id, run]));
  for (const run of results.runs) assert.equal(run.task, "ballast");

  // The hidden suite: 60 checks, 54 pass for the first foreman run. Its group
  // pass rates are grade.json's fractions, normalised to percents.
  assert.equal(byId[F1].hiddenPassRate, 90);
  assert.deepEqual(byId[F1].groups, {
    protocol: 100,
    policy: 100 * (11 / 12),
    schedule: 90,
    persistence: 100 * (7 / 8),
    faults: 75,
    cli: 100,
    lifecycle: 100,
  });
  assert.equal(byId[F1].faultScore, 75);
  assert.deepEqual(byId[F1].ownTests, { npmTestPassed: true, count: 24 });
  assert.deepEqual(byId[F1].codeReview, { result: "won", score: 7.5 });
  assert.equal(byId[F1].pairId, "pair-01");

  // The capped Claude Code run: 35 of 60, and its own tests did not pass.
  closeTo(byId[C2].hiddenPassRate, 100 * (35 / 60), "capped run hidden pass rate");
  closeTo(byId[C2].faultScore, 100 * (5 / 12), "capped run fault score");
  assert.deepEqual(byId[C2].ownTests, { npmTestPassed: false, count: 10 });
  // Round 1 prefers the C run, round 2 prefers the F run: a tie.
  assert.deepEqual(byId[C2].codeReview, { result: "tie", score: 6.5 });
  assert.deepEqual(byId[F2].codeReview, { result: "tie", score: 7 });
  assert.deepEqual(byId[C1].codeReview, { result: "lost", score: 5 });
});

test("ballast results: per-arm medians of every quality figure", async (t) => {
  const root = collectedRoot(t);
  const { results } = await buildResults({ root, benchDir: BENCH, task: "ballast" });
  const { F, C } = results.arms;

  assert.equal(F.n, 2);
  assert.equal(C.n, 2);
  // Walls: F 38 and 52 min, C 68 and 75 (the cap).
  assert.deepEqual(F.wallMs, { median: 2_700_000, min: 2_280_000, max: 3_120_000 });
  assert.deepEqual(C.wallMs, { median: 4_290_000, min: 4_080_000, max: 4_500_000 });

  // Hidden pass rate: F 90 and 86.7 -> 88.3; C 75 and 58.3 -> 66.7.
  closeTo(F.hiddenPassRate.median, 100 * ((54 / 60 + 52 / 60) / 2), "F hidden median");
  closeTo(C.hiddenPassRate.median, 100 * ((45 / 60 + 35 / 60) / 2), "C hidden median");

  // Fault score: the faults group's pass rate, F 9/12 twice, C 7/12 and 5/12.
  assert.deepEqual(F.faultScore, { median: 75, min: 75, max: 75 });
  closeTo(C.faultScore.median, 100 * ((7 / 12 + 5 / 12) / 2), "C fault median");

  // Per group, the median of the two runs' rates.
  const groupMedians = {
    protocol: [95, 75],
    policy: [100 * ((11 / 12 + 1) / 2), 75],
    schedule: [90, 70],
    persistence: [100 * ((7 / 8 + 6 / 8) / 2), 100 * ((6 / 8 + 4 / 8) / 2)],
    faults: [75, 50],
    cli: [90, 70],
    lifecycle: [100, 100 * (2 / 3)],
  };
  for (const [group, [f, c]] of Object.entries(groupMedians)) {
    closeTo(F.groups[group].median, f, `F ${group} median`);
    closeTo(C.groups[group].median, c, `C ${group} median`);
  }

  // Code review: pair-01 goes to F, pair-02 is a tie, so each arm has one tie.
  assert.deepEqual(F.codeReview, { wins: 1, losses: 0, ties: 1 });
  assert.deepEqual(C.codeReview, { wins: 0, losses: 1, ties: 1 });

  // Own tests: F 24 and 18, C 12 and 10; one C run's npm test failed.
  assert.deepEqual(F.ownTestCount, { median: 21, min: 18, max: 24 });
  assert.deepEqual(C.ownTestCount, { median: 11, min: 10, max: 12 });
  assert.equal(F.ownTestsPassed, 2);
  assert.equal(C.ownTestsPassed, 1);
});

test("ballast results: ratios, cost and limits come from the same rules as Shuttle", async (t) => {
  const root = collectedRoot(t);
  const { results, warnings } = await buildResults({ root, benchDir: BENCH, task: "ballast" });
  assert.deepEqual(warnings, []);

  closeTo(results.ratios.time.value, 2_700_000 / 4_290_000, "time ratio");
  closeTo(results.ratios.claudeLimit.value, 12.5 / 21.5, "Claude 5-hour ratio");
  closeTo(results.ratios.hidden.value, 1.325, "hidden ratio");
  // Cost: F $7.65 and $7.48, C $24.79 and $24.28 (API-equivalent USD).
  closeTo(results.arms.F.costUsd.median, 7.5669013, "F cost median", 1e-6);
  closeTo(results.arms.C.costUsd.median, 24.533008, "C cost median", 1e-6);
  closeTo(results.ratios.cost.value, 7.5669013 / 24.533008, "cost ratio", 1e-6);

  assert.deepEqual(results.arms.F.claude5hDelta, { median: 12.5, min: 11, max: 14 });
  assert.deepEqual(results.arms.C.claude5hDelta, { median: 21.5, min: 19, max: 24 });
  // The capped run is the one flagged one.
  assert.deepEqual(results.flags, [{ runId: C2, flags: ["cap-hit", "no-final-result"] }]);
});

test("--task keeps Ballast and Shuttle runs apart in one root", async (t) => {
  const root = mixedRoot(t);

  const ballast = await buildResults({ root, benchDir: BENCH, task: "ballast" });
  assert.equal(ballast.results.runs.length, 4);
  assert.equal(ballast.results.task, "ballast");
  assert.ok(
    ballast.warnings.some((warning) => warning.includes(SHUTTLE_RUN) && warning.includes("shuttle run")),
    "the Shuttle run is reported as skipped",
  );

  const shuttle = await buildResults({ root, benchDir: BENCH });
  assert.equal(shuttle.results.task, "shuttle");
  assert.deepEqual(
    shuttle.results.runs.map((run) => run.id),
    [SHUTTLE_RUN],
  );
  assert.ok(
    shuttle.warnings.some((warning) => warning.includes("ballast run")),
    "the Ballast runs are reported as skipped",
  );
  // The Shuttle page still renders from a mixed root, playtest row and all.
  const html = renderReportHtml(shuttle.results);
  assert.ok(html.includes("your playtest feel"), "the Shuttle quality panel is unchanged");
  assert.ok(html.includes("35 min cap"));
  assert.ok(!html.includes("fault handling"));
});

test("a missing code-review file leaves that pair's review null", async (t) => {
  const root = collectedRoot(t);
  fs.rmSync(path.join(root, "judge-ballast", "pair-02.json"));

  const { results } = await buildResults({ root, benchDir: BENCH, task: "ballast" });
  const byId = Object.fromEntries(results.runs.map((run) => [run.id, run]));
  assert.equal(byId[F1].codeReview.result, "won");
  assert.equal(byId[F2].codeReview, null);
  assert.equal(byId[C2].codeReview, null);
  assert.deepEqual(results.arms.F.codeReview, { wins: 1, losses: 0, ties: 0 });

  // The page still renders, with n/a where the review is missing.
  const html = renderReportHtml(results);
  assert.ok(html.includes("code review"));
  assert.ok(html.includes("fault handling"));
});

test("CLI renders a 1600x1000 Ballast report.png next to results.json", async (t) => {
  const root = collectedRoot(t);
  const out = path.join(tempDir(t), "out");
  const result = spawnSync(
    process.execPath,
    [REPORT, "--root", root, "--task", "ballast", "--out", out],
    { cwd: BENCH, encoding: "utf8", timeout: 90_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /wrote .*results\.json/);

  const results = JSON.parse(fs.readFileSync(path.join(out, "results.json"), "utf8"));
  assert.equal(results.task, "ballast");
  assert.equal(results.runs.length, 4);
  assert.equal(results.root, root);
  closeTo(results.arms.F.hiddenPassRate.median, 100 * ((54 / 60 + 52 / 60) / 2), "hidden median");

  const html = fs.readFileSync(path.join(out, "report.html"), "utf8");
  assert.ok(html.includes("Ballast"), "the title names the task");
  assert.ok(html.includes("75 min cap"));
  assert.ok(html.includes("fault handling"), "the fault score row is there");
  assert.ok(html.includes("protocol") && html.includes("lifecycle"), "the per-group table is there");
  assert.ok(html.includes("both judge rounds agree"), "the verdict caveat is there");
  assert.ok(!html.includes("your playtest feel"), "no playtest row for Ballast");
  assert.ok(!html.includes("blind judge"));

  const png = fs.readFileSync(path.join(out, "report.png"));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  assert.equal(png.readUInt32BE(16), 1600, "PNG width");
  assert.equal(png.readUInt32BE(20), 1000, "PNG height");
  assert.ok(png.length > 20_000, "report.png should not be an empty image");
});

test("the CLI defaults to Shuttle and says so when a root has none", (t) => {
  const root = collectedRoot(t);
  const out = path.join(tempDir(t), "out");
  const result = spawnSync(process.execPath, [REPORT, "--root", root, "--out", out], {
    cwd: BENCH,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no shuttle runs with metrics\.json/);
  assert.ok(!fs.existsSync(path.join(out, "report.png")));
});
