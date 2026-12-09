// Project setup, the install cache and stray-file detection (lib/setup.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tmpDir, FIXTURE_TASKS } from "./helpers.mjs";
import { loadTask } from "../lib/common.mjs";
import { copyStart, depsHash, ensureInstall, setupProject, strayFiles, depDirs } from "../lib/setup.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("copyStart copies start/ only and skips node_modules and .git", () => {
  const base = tmpDir();
  const start = path.join(base, "start");
  fs.mkdirSync(path.join(start, "node_modules", "x"), { recursive: true });
  fs.mkdirSync(path.join(start, ".git"), { recursive: true });
  fs.mkdirSync(path.join(start, "src"), { recursive: true });
  fs.writeFileSync(path.join(start, "src", "a.js"), "a");
  const project = path.join(base, "project");
  copyStart(start, project);
  assert.deepEqual(fs.readdirSync(project), ["src"]);
});

test("setupProject on the fixture: no reference or hidden files, one start commit", async () => {
  const base = tmpDir();
  const task = loadTask("tiny", FIXTURE_TASKS);
  const cacheDir = await ensureInstall(task, path.join(base, "root"));
  const project = path.join(base, "project");
  const s = setupProject({ task, project, cacheDir });
  assert.deepEqual(s.deps, ["node_modules"]);
  assert.deepEqual(fs.readdirSync(project).sort(), [".git", "check.mjs", "node_modules", "package.json", "src"]);
  assert.equal(git(project, "log", "--oneline").split("\n").length, 1);
  assert.equal(git(project, "status", "--porcelain"), "");
  assert.deepEqual(s.baseline, []);
});

test("the install runs once per lock file and is shared", async () => {
  const base = tmpDir();
  const counter = path.join(base, "count.txt");
  const start = path.join(base, "task", "start");
  fs.mkdirSync(start, { recursive: true });
  fs.writeFileSync(path.join(start, "package-lock.json"), '{"v":1}');
  const task = { name: "t", startDir: start, install: `echo x >> ${counter} && mkdir -p node_modules/p` };
  const root = path.join(base, "root");
  const [a, b] = await Promise.all([ensureInstall(task, root), ensureInstall(task, root)]);
  assert.equal(a, b);
  const c = await ensureInstall(task, root);
  assert.equal(c, a);
  assert.ok(fs.readFileSync(counter, "utf8").trim().split("\n").length <= 2, "a parallel race may install twice, never more");
  assert.deepEqual(depDirs(a), ["node_modules"]);
  const h1 = depsHash(start, task.install).hash;
  fs.writeFileSync(path.join(start, "package-lock.json"), '{"v":2}');
  assert.notEqual(depsHash(start, task.install).hash, h1, "a new lock file is a new cache");
  assert.equal(await ensureInstall({ ...task, install: null }, root), null);
});

test("a failed install throws with the output tail", async () => {
  const base = tmpDir();
  const start = path.join(base, "start");
  fs.mkdirSync(start);
  await assert.rejects(ensureInstall({ name: "bad", startDir: start, install: "echo boom >&2; exit 3" }, path.join(base, "root")), /exit 3.*boom/s);
});

test("strayFiles: new, changed and ignored files outside .foreman/ and deps", () => {
  const base = tmpDir();
  const project = path.join(base, "p");
  fs.mkdirSync(path.join(project, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(project, ".gitignore"), "dist/\n");
  fs.writeFileSync(path.join(project, "a.txt"), "a");
  fs.writeFileSync(path.join(project, "old.log"), "x"); // in the baseline
  git(project, "init", "-q", "-b", "main");
  fs.appendFileSync(path.join(project, ".git", "info", "exclude"), ".foreman/\n/node_modules\n");
  git(project, "add", ".gitignore", "a.txt");
  git(project, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start");
  const baseline = strayFiles(project, ["node_modules"], []);
  assert.deepEqual(baseline, [{ status: "??", path: "old.log" }]);

  fs.mkdirSync(path.join(project, ".foreman", "wt", "t1"), { recursive: true });
  fs.writeFileSync(path.join(project, ".foreman", "wt", "t1", "ok.js"), "fine");
  assert.deepEqual(strayFiles(project, ["node_modules"], baseline), [], "worktree writes are not strays");

  fs.writeFileSync(path.join(project, "a.txt"), "changed");
  fs.mkdirSync(path.join(project, "dist"));
  fs.writeFileSync(path.join(project, "dist", "out.js"), "built");
  fs.mkdirSync(path.join(project, "src"));
  fs.writeFileSync(path.join(project, "src", "new.js"), "new");
  fs.writeFileSync(path.join(project, "node_modules", "x", "y.js"), "dep");
  assert.deepEqual(strayFiles(project, ["node_modules"], baseline).map((e) => `${e.status} ${e.path}`).sort(),
    [" M a.txt", "!! dist", "?? src/new.js"]);
});
