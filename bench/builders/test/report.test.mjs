// Report math: means over reps, totals per model, judge W/T/L (lib/report.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, fakeRun, runNode, harnessEnv, readJson } from "./helpers.mjs";
import { buildReport, renderMarkdown } from "../lib/report.mjs";

const result = (model, rep, o = {}) => ({
  runId: `2026120${rep}-100000-tiny-${model}-r${rep}`, task: "tiny", model, rep, state: "done", capHit: false, wallMin: 10,
  metrics: { toolCalls: 10, toolErrors: 1, outTokPerMin: 100, total: { cost: 0.1, tokens: { input: 100, output: 50, reasoning: 10, cacheRead: 900, cacheWrite: 0 } } },
  questions: { count: 0 }, watchdogKills: { count: 0 }, strayFiles: { count: 0 },
  hidden: { total: 4, passed: 4, passRate: 1 }, testCmd: { cmd: "npm test", passed: true },
  ...o,
});

function makeRoot() {
  const root = tmpDir();
  fakeRun(root, result("deepseek", 1, { wallMin: 6, metrics: { toolCalls: 20, toolErrors: 2, outTokPerMin: 300, total: { cost: 0.02, tokens: { input: 1000, output: 400, reasoning: 100, cacheRead: 9000, cacheWrite: 5 } } }, hidden: { total: 4, passed: 2, passRate: 0.5 }, questions: { count: 1 } }));
  fakeRun(root, result("deepseek", 2, { wallMin: 10, metrics: { toolCalls: 30, toolErrors: 0, outTokPerMin: 100, total: { cost: 0.04, tokens: { input: 2000, output: 600, reasoning: 0, cacheRead: 1000, cacheWrite: 0 } } }, testCmd: { cmd: "npm test", passed: false }, capHit: true, watchdogKills: { count: 2 }, strayFiles: { count: 1 } }));
  // An older rep 2 run of deepseek is replaced by the newer one above.
  fakeRun(root, result("deepseek", 2, { runId: "20261201-000000-tiny-deepseek-r2", wallMin: 99 }));
  fakeRun(root, result("ember", 1, { wallMin: 4 }));
  fakeRun(root, result("ember", 2, { wallMin: 8, hidden: { error: "hidden checks timed out" } }));
  fs.mkdirSync(path.join(root, "runs", "20261209-120000-tiny-ember-r3")); // running: no result.json
  fs.mkdirSync(path.join(root, "judge"));
  const j = (rep, winner) => fs.writeFileSync(path.join(root, "judge", `tiny-r${rep}.json`), JSON.stringify({ task: "tiny", rep, winner, runs: { deepseek: "x", ember: "y" } }));
  j(1, "ember"); j(2, "tie");
  return root;
}

test("per task and model: means over reps, each rep kept", () => {
  const r = buildReport(makeRoot());
  const d = r.tasks.tiny.deepseek;
  assert.equal(d.reps.length, 2);
  assert.deepEqual(d.reps.map((x) => x.wallMin), [6, 10], "the newer run of a rep wins");
  assert.equal(d.mean.wallMin, 8);
  assert.equal(d.mean.cost, 0.03);
  assert.equal(d.mean.tokIn, (1000 + 9000 + 2000 + 1000) / 2);
  assert.equal(d.mean.tokOut, (500 + 600) / 2);
  assert.equal(d.mean.outTokPerMin, 200);
  assert.equal(d.mean.toolCalls, 25);
  assert.equal(d.mean.toolErrors, 1);
  assert.equal(d.mean.questions, 0.5);
  assert.equal(d.mean.kills, 1);
  assert.equal(d.mean.stray, 0.5);
  assert.equal(d.mean.hiddenPassRate, 0.75);
  assert.equal(d.mean.testPasses, 1);
  assert.equal(d.mean.testRuns, 2);
  assert.equal(d.mean.capHits, 1);
  assert.deepEqual(d.judge, { wins: 0, ties: 1, losses: 1, pairs: 2 });
  const e = r.tasks.tiny.ember;
  assert.equal(e.mean.hiddenPassRate, 0.5, "hidden checks that could not run score 0");
  assert.deepEqual(e.judge, { wins: 1, ties: 1, losses: 0, pairs: 2 });
});

test("totals per model", () => {
  const t = buildReport(makeRoot()).totals;
  assert.equal(t.deepseek.runs, 2);
  assert.equal(t.deepseek.wallMin, 16);
  assert.equal(Math.round(t.deepseek.cost * 1000) / 1000, 0.06);
  assert.equal(t.deepseek.toolCalls, 50);
  assert.equal(t.deepseek.kills, 2);
  assert.equal(t.deepseek.meanWallMin, 8);
  assert.equal(t.ember.wallMin, 12);
  assert.equal(t.ember.testPasses, 2);
  assert.equal(t.ember.judge.wins, 1);
});

test("markdown shows mean and reps; the CLI writes report.md and report.json", async () => {
  const root = makeRoot();
  const md = renderMarkdown(buildReport(root));
  assert.match(md, /\| tiny \| deepseek \| 2 \(1 capped\) \| 8 \(6 \/ 10\) \| \$0\.0300 \(\$0\.0200 \/ \$0\.0400\) \|/);
  assert.match(md, /\| 75% \(50% \/ 100%\) \| 1\/2 \| 0\/1\/1 \|/);
  assert.match(md, /## Totals per model/);
  const res = await runNode("report.mjs", ["--root", root], { env: harnessEnv(tmpDir()) });
  assert.equal(res.code, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(root, "report.md")));
  assert.equal(readJson(path.join(root, "report.json")).totals.ember.runs, 2);
});
