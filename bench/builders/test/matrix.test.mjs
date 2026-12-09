// The matrix: interleaved order, resume, the parallel limit and the DeepSeek
// peak policy (lib/matrix.mjs), and the CLI's dry run.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, harnessEnv, runNode, fakeRun, readJson } from "./helpers.mjs";
import { buildPlan, runMatrix } from "../lib/matrix.mjs";

const order = (jobs) => jobs.map((j) => `${j.task}:${j.model}:${j.rep}`);

test("buildPlan interleaves: reps outer, tasks, and the first model alternates", () => {
  const jobs = buildPlan({ tasks: ["a", "b"], models: ["deepseek", "ember"], reps: 2 });
  assert.deepEqual(order(jobs), [
    "a:deepseek:1", "a:ember:1", "b:ember:1", "b:deepseek:1",
    "a:ember:2", "a:deepseek:2", "b:deepseek:2", "b:ember:2",
  ]);
  assert.equal(jobs[0].key, "a|deepseek|1");
});

// A fake spawner: each job "runs" until the test releases it.
function fakeSpawner() {
  const live = new Map();
  const started = [];
  let maxLive = 0;
  return {
    started, live, get maxLive() { return maxLive; },
    spawnJob: (job) => new Promise((resolve) => { started.push(job.key); live.set(job.key, resolve); maxLive = Math.max(maxLive, live.size); }),
    finish(key, code = 0) { const r = live.get(key); live.delete(key); r({ code }); },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test("runMatrix skips finished combinations and keeps the parallel limit", async () => {
  const jobs = buildPlan({ tasks: ["a", "b"], models: ["deepseek", "ember"], reps: 1 });
  const sp = fakeSpawner();
  const done = new Set(["a|ember|1"]);
  const p = runMatrix({ jobs, parallel: 2, isDone: (j) => done.has(j.key), spawnJob: sp.spawnJob, sleep: () => tick() });
  await tick(); await tick();
  assert.deepEqual(sp.started, ["a|deepseek|1", "b|ember|1"]);
  sp.finish("a|deepseek|1");
  await tick(); await tick(); await tick();
  assert.deepEqual(sp.started, ["a|deepseek|1", "b|ember|1", "b|deepseek|1"]);
  sp.finish("b|ember|1", 1);
  sp.finish("b|deepseek|1");
  const out = await p;
  assert.equal(sp.maxLive, 2);
  assert.deepEqual(out.map((j) => j.status), ["done", "skipped", "failed", "done"]);
});

test("in DeepSeek peak hours deepseek runs wait while ember runs go on", async () => {
  const jobs = buildPlan({ tasks: ["a", "b"], models: ["deepseek", "ember"], reps: 1 });
  const sp = fakeSpawner();
  let peak = true;
  const logs = [];
  let sleeps = 0;
  const p = runMatrix({
    jobs, parallel: 4, isPeak: () => peak, peakEndsAt: () => Date.UTC(2026, 11, 9, 10), spawnJob: sp.spawnJob,
    sleep: async () => { sleeps += 1; await tick(); }, log: (l) => logs.push(l),
  });
  await tick(); await tick();
  assert.deepEqual(sp.started, ["a|ember|1", "b|ember|1"], "only ember during the peak");
  assert.ok(logs.some((l) => /DeepSeek peak hours now \(until 2026-12-09T10:00:00.000Z\): 2 deepseek run\(s\) wait/.test(l)));
  assert.equal(jobs.find((j) => j.key === "a|deepseek|1").status, "waiting-peak");
  sp.finish("a|ember|1"); sp.finish("b|ember|1");
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(sp.started.length, 2, "still waiting: only deepseek left and still peak");
  assert.ok(sleeps > 0);
  peak = false;
  for (let i = 0; i < 10 && sp.started.length < 4; i++) await tick();
  assert.deepEqual(sp.started.slice(2), ["a|deepseek|1", "b|deepseek|1"]);
  sp.finish("a|deepseek|1"); sp.finish("b|deepseek|1");
  const out = await p;
  assert.ok(out.every((j) => j.status === "done"));
  assert.equal(logs.filter((l) => /peak hours now/.test(l)).length, 1, "the notice is printed once per peak window");
});

test("--allow-peak runs deepseek in peak hours", async () => {
  const jobs = buildPlan({ tasks: ["a"], models: ["deepseek", "ember"], reps: 1 });
  const sp = fakeSpawner();
  const p = runMatrix({ jobs, parallel: 4, allowPeak: true, isPeak: () => true, spawnJob: sp.spawnJob, sleep: () => tick() });
  await tick(); await tick();
  assert.deepEqual(sp.started, ["a|deepseek|1", "a|ember|1"]);
  sp.finish("a|deepseek|1"); sp.finish("a|ember|1");
  await p;
});

test("CLI --dry-run lists the plan and marks finished combinations as skipped", async () => {
  const base = tmpDir();
  const root = path.join(base, "root");
  fakeRun(root, { runId: "20261209-100000-tiny-ember-r1", task: "tiny", model: "ember", rep: 1 });
  const res = await runNode("matrix.mjs", ["--reps", "2", "--root", root, "--dry-run", "--allow-peak"], { env: harnessEnv(path.join(base, "home")) });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /4 combination\(s\), 4 at once/);
  assert.match(res.stdout, /1\. tiny deepseek r1: run/);
  assert.match(res.stdout, /2\. tiny ember r1: skip \(has result\.json\)/);
  assert.match(res.stdout, /3\. tiny ember r2: run/);
  assert.match(res.stdout, /4\. tiny deepseek r2: run/);
  assert.equal(fs.existsSync(path.join(root, "matrix.json")), false);
});

test("CLI runs the remaining combinations as child runs and writes matrix.json", async () => {
  const base = tmpDir();
  const root = path.join(base, "root");
  fakeRun(root, { runId: "20261209-100000-tiny-ember-r1", task: "tiny", model: "ember", rep: 1 });
  const res = await runNode("matrix.mjs", ["--models", "ember", "--reps", "2", "--parallel", "2", "--root", root], { env: harnessEnv(path.join(base, "home")), timeoutMs: 90_000 });
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const m = readJson(path.join(root, "matrix.json"));
  assert.deepEqual(m.jobs.map((j) => `${j.rep}:${j.status}`), ["1:skipped", "2:done"]);
  const runs = fs.readdirSync(path.join(root, "runs")).filter((n) => n.endsWith("-tiny-ember-r2"));
  assert.equal(runs.length, 1);
  assert.equal(readJson(path.join(root, "runs", runs[0], "result.json")).state, "done");
});
