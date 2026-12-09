// run.mjs end to end with the fake OpenCode: project setup, the foreman
// task, question auto-answers, stray files, the cap, hidden checks, own tests
// and the metrics in result.json.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tmpDir, harnessEnv, runNode, readJson, onlyRunDir } from "./helpers.mjs";
import { NO_ARCHITECT } from "../lib/common.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("--dry-run prints the plan and creates nothing", async () => {
  const base = tmpDir();
  const root = path.join(base, "root");
  const res = await runNode("run.mjs", ["--task", "tiny", "--model", "ember", "--dry-run", "--root", root], { env: harnessEnv(path.join(base, "home")) });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /DRY RUN \d{8}-\d{6}-tiny-ember-r1/);
  assert.match(res.stdout, /FOREMAN_MODEL=meta\/muse-ember-1\.1 \(builder runs as meta\/muse-ember-1\.1#high\)/);
  assert.match(res.stdout, /kind: logic/);
  assert.match(res.stdout, /test_cmd: node check\.mjs && node --test test\//);
  assert.match(res.stdout, /cap: 20 min/);
  assert.equal(fs.existsSync(root), false, "no run folder");
  assert.equal(fs.existsSync(path.join(base, "home")), false, "core.js was not imported");
});

test("bad flags fail with a clear message", async () => {
  const base = tmpDir();
  const env = harnessEnv(path.join(base, "home"));
  let res = await runNode("run.mjs", ["--task", "tiny", "--model", "gpt"], { env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /--model must be one of deepseek, ember/);
  res = await runNode("run.mjs", ["--task", "nope", "--model", "ember", "--dry-run"], { env });
  assert.match(res.stderr, /no task nope/);
});

test("a full run: setup, auto-answer, stray file, checks and metrics", async () => {
  const base = tmpDir();
  const root = path.join(base, "root");
  const home = path.join(base, "home");
  const res = await runNode("run.mjs", ["--task", "tiny", "--model", "deepseek", "--rep", "2", "--root", root], { env: harnessEnv(home, { FAKE_OC_MODE: "ask,stray" }) });
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const dir = onlyRunDir(root);
  assert.match(path.basename(dir), /^\d{8}-\d{6}-tiny-deepseek-r2$/);
  const project = path.join(dir, "project");

  // Setup: start/ only, one commit, deps cloned and git-excluded.
  assert.ok(fs.existsSync(path.join(project, "src", "add.js")));
  assert.equal(fs.existsSync(path.join(project, "REFERENCE_MARKER.txt")), false, "no reference/ files");
  assert.equal(fs.existsSync(path.join(project, "HIDDEN_MARKER.txt")), false, "no hidden/ files");
  assert.equal(fs.existsSync(path.join(project, "hidden")), false);
  assert.equal(fs.existsSync(path.join(project, "reference")), false);
  assert.equal(git(project, "log", "--format=%s", "main"), "start");
  assert.equal(git(project, "branch", "--show-current"), "main");
  assert.ok(fs.existsSync(path.join(project, "node_modules", "fakedep", "package.json")));
  assert.equal(git(project, "ls-files", "node_modules"), "", "node_modules is not committed");
  assert.equal(fs.readdirSync(path.join(root, "cache", "tiny")).filter((n) => !n.endsWith(".log")).length, 1, "one install cache");

  const r = readJson(path.join(dir, "result.json"));
  assert.equal(r.task, "tiny");
  assert.equal(r.model, "deepseek");
  assert.equal(r.foremanModel, "deepseek/deepseek-flash");
  assert.equal(r.rep, 2);
  assert.equal(r.runId, path.basename(dir));
  assert.match(r.taskId, /^t/);
  assert.equal(r.state, "done");
  assert.equal(r.capHit, false);
  assert.ok(r.startedAt && r.endedAt && r.wallMin >= 0);
  assert.deepEqual(r.routes.map((x) => x.model), ["deepseek/deepseek-flash#high"]);
  assert.deepEqual(r.foreignRuns, []);

  // The foreman task: real home, the fixture's fields.
  const meta = readJson(path.join(home, "tasks", r.taskId, "meta.json"));
  assert.equal(meta.mode, "build");
  assert.equal(meta.kind, "logic");
  assert.deepEqual(meta.files, ["src/add.js", "test/add.test.js"]);
  assert.equal(meta.test_cmd, "node check.mjs && node --test test/");
  assert.equal(meta.project, fs.realpathSync(project));
  assert.equal(fs.readFileSync(path.join(home, "tasks", r.taskId, "node-modules-seen.txt"), "utf8"), "true", "the builder's worktree had node_modules");

  // Question auto-answer.
  assert.equal(r.questions.count, 1);
  assert.equal(r.questions.items[0].question, "Which name?");
  assert.equal(fs.readFileSync(path.join(home, "tasks", r.taskId, "answer-seen.txt"), "utf8"), NO_ARCHITECT);

  // Metrics summed from the fake's two step_finish events.
  assert.equal(r.metrics.steps, 2);
  assert.deepEqual(r.metrics.tokens, { input: 1500, output: 300, reasoning: 50, cacheRead: 7000, cacheWrite: 10 });
  assert.equal(r.metrics.cost, 0.03);
  assert.equal(r.metrics.toolCalls, 3);
  assert.deepEqual(r.metrics.toolsByName, { read: 1, bash: 1, write: 1 });
  assert.equal(r.metrics.toolErrors, 1);
  assert.equal(r.metrics.total.cost, 0.03);
  assert.ok(r.metrics.outTokPerMin > 0);

  // Stray file, checks, diff, test files, done.
  assert.deepEqual(r.strayFiles.items, [{ status: "??", path: "STRAY.txt" }]);
  assert.equal(r.watchdogKills.count, 0);
  assert.equal(r.hidden.total, 3);
  assert.equal(r.hidden.passRate, 1);
  assert.equal(r.testCmd.passed, true);
  assert.equal(r.testFiles.added, 1);
  assert.deepEqual(r.changedFiles.sort(), ["src/add.js", "test/add.test.js"]);
  assert.match(fs.readFileSync(path.join(dir, "diff.patch"), "utf8"), /\+  return a \+ b;/);
  assert.equal(r.done.summary, "Implemented add().");
  assert.match(r.done.risks, /default/);
});

test("the cap stops a builder that never finishes", async () => {
  const base = tmpDir();
  const root = path.join(base, "root");
  const t0 = Date.now();
  const res = await runNode("run.mjs", ["--task", "tiny", "--model", "ember", "--root", root, "--cap-min", "0.05"], { env: harnessEnv(path.join(base, "home"), { FAKE_OC_MODE: "hang" }) });
  assert.equal(res.code, 0, res.stdout + res.stderr);
  assert.ok(Date.now() - t0 < 40_000, "did not wait for the fake's 120 s sleep");
  const r = readJson(path.join(onlyRunDir(root), "result.json"));
  assert.equal(r.capHit, true);
  assert.equal(r.state, "stopped");
  assert.match(r.stopReason, /bench cap/);
  assert.equal(r.metrics.steps, 1);
  assert.ok(r.hidden.passRate < 1, "the unsolved start fails hidden checks");
  assert.equal(r.done, null);
  assert.equal(r.strayFiles.count, 0);
});
