// Tests for project roots in linked git worktrees, idempotent task start, and
// the node_modules link in builder worktrees (src/core.js, src/ops.js).
// No real builder runs: FOREMAN_OPENCODE is a tiny script that can sleep, so a
// "builder" process is alive while a test needs one.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-fixwt-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
delete process.env.FOREMAN_MODEL;
delete process.env.FOREMAN_PARALLEL_SCOPE;
delete process.env.FOREMAN_MAX_PARALLEL;

const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$FOREMAN_EXIT.runs"
sleep "\${FOREMAN_TEST_SLEEP:-0}"
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));
const ops = await import("../src/ops.js");

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd, msg) => sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(25); }
  assert.fail(`timed out waiting for ${label}`);
}

function repo(name, files = { "a.txt": "a\n" }) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  sh(dir, "add", "-A");
  commit(dir, "one");
  return dir;
}

// Run a build task's (fake) builder to its end, as if it wrote `file` and
// called done.
async function finishBuild(id, file = "work.txt") {
  const m = C.meta(id);
  await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), `${id}'s run to end`);
  fs.writeFileSync(path.join(m.cwd, file), "from the builder\n");
  fs.writeFileSync(path.join(C.taskDir(id), "done.json"), JSON.stringify({ summary: "did it" }));
  C.sweepExits();
  assert.equal(C.meta(id).state, "done");
}

function killBuilder(id) {
  const m = C.meta(id);
  try { process.kill(-m.pid, "SIGKILL"); } catch {}
  fs.writeFileSync(path.join(C.taskDir(id), "exit"), "killed");
  C.setMeta(id, { state: "stopped", exitReported: true });
}

test("a linked worktree is its own project: builders branch from it and merge into its branch", async () => {
  process.env.FOREMAN_TEST_SLEEP = "0";
  const main = repo("wt-main");
  const card = path.join(main, ".claude", "worktrees", "card-autofill");
  sh(main, "worktree", "add", "-q", "-b", "card", card);
  fs.writeFileSync(path.join(card, "card.txt"), "card work\n");
  sh(card, "add", "-A");
  commit(card, "card commit");
  fs.mkdirSync(path.join(card, "sub"));

  assert.equal(C.repoRoot(card), card, "the worktree, not the main checkout");
  assert.equal(C.repoRoot(path.join(card, "sub")), card, "a subfolder maps to its checkout's top level");
  assert.equal(C.repoRoot(main), main);

  const mainHead = sh(main, "rev-parse", "HEAD");
  const cardHead = sh(card, "rev-parse", "HEAD");
  const id = C.createTask({ title: "in the worktree", spec: "x", project: C.repoRoot(card) });
  assert.equal(C.startTask(id), "started");
  const m = C.meta(id);
  assert.equal(m.base, cardHead, "branched from the worktree's HEAD");
  assert.equal(m.cwd, path.join(card, ".foreman", "wt", id));
  assert.equal(m.target, "card");
  assert.equal(C.repoRoot(m.cwd), card, "a foreman builder worktree maps back to its project");
  assert.equal(sh(card, "status", "--porcelain"), "", ".foreman/ is git-excluded in the worktree project");

  await finishBuild(id);
  const out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /merged/);
  assert.equal(sh(main, "rev-parse", "HEAD"), mainHead, "the main checkout's branch is untouched");
  assert.equal(sh(card, "rev-parse", "--abbrev-ref", "HEAD"), "card");
  assert.ok(fs.existsSync(path.join(card, "work.txt")), "the work landed on the worktree's branch");
  assert.equal(fs.existsSync(path.join(main, "work.txt")), false);
});

test("merge refuses a detached HEAD or a switched branch at the project path", async () => {
  process.env.FOREMAN_TEST_SLEEP = "0";
  const proj = repo("wt-detached");
  const id = C.createTask({ title: "detach", spec: "x", project: proj });
  C.startTask(id);
  await finishBuild(id);

  sh(proj, "checkout", "-q", "--detach");
  let out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /STOPPED: .*detached HEAD/);
  assert.equal(C.meta(id).state, "done");

  sh(proj, "checkout", "-q", "-b", "other");
  out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /started from branch main, but the checkout at .* is now on other/);
  assert.equal(C.meta(id).state, "done");

  sh(proj, "checkout", "-q", "main");
  out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /merged/);
  assert.equal(C.meta(id).state, "merged");
});

test("startTask twice does not start a second builder and never marks a running task failed", async () => {
  process.env.FOREMAN_TEST_SLEEP = "20";
  const proj = repo("wt-twice");
  const id = C.createTask({ title: "twice", spec: "x", project: proj });
  try {
    assert.equal(C.startTask(id), "started");
    const first = C.meta(id);
    assert.ok(C.pidAlive(first.pid));
    assert.equal(C.startTask(id), "running", "a live builder is reported, not restarted");
    assert.equal(C.meta(id).pid, first.pid);

    // A second planner's scheduleQueue still saw the task as queued.
    C.setMeta(id, { state: "queued" });
    C.scheduleQueue();
    const m = C.meta(id);
    assert.equal(m.state, "running");
    assert.equal(m.pid, first.pid);
    const stopped = fs.readdirSync(C.INBOX).map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => e?.task === id);
    assert.deepEqual(stopped, [], "no 'could not start' event");
    await sleep(200);
    const runs = fs.readFileSync(path.join(C.taskDir(id), "exit.runs"), "utf8").match(/^run --format/gm);
    assert.equal(runs.length, 1, "OpenCode ran once");
  } finally { killBuilder(id); }
});

test("startTask reuses the branch and worktree a half-finished start left", () => {
  process.env.FOREMAN_TEST_SLEEP = "0";
  const proj = repo("wt-reuse");
  const head = sh(proj, "rev-parse", "HEAD");

  // Branch and worktree exist, meta never got them (the start died halfway).
  const a = C.createTask({ title: "reuse both", spec: "x", project: proj });
  const wtA = path.join(proj, ".foreman", "wt", a);
  sh(proj, "worktree", "add", "-q", "-b", `foreman/${a}`, wtA, head);
  assert.equal(C.startTask(a), "started");
  assert.equal(C.meta(a).cwd, wtA);
  assert.equal(C.meta(a).base, head);

  // Only the branch is left; the worktree folder is gone.
  const b = C.createTask({ title: "reuse branch", spec: "x", project: proj });
  const wtB = path.join(proj, ".foreman", "wt", b);
  sh(proj, "worktree", "add", "-q", "-b", `foreman/${b}`, wtB, head);
  fs.rmSync(wtB, { recursive: true, force: true });
  assert.equal(C.startTask(b), "started");
  assert.equal(C.currentBranch(wtB), `foreman/${b}`);
  assert.equal(C.meta(b).state, "running");
});

test("a build worktree links the project's node_modules and git ignores the link", async () => {
  process.env.FOREMAN_TEST_SLEEP = "0";
  const proj = repo("wt-modules", { "a.txt": "a\n", ".gitignore": "node_modules/\n" });
  fs.mkdirSync(path.join(proj, "node_modules", "left-pad"), { recursive: true });
  fs.writeFileSync(path.join(proj, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");

  const id = C.createTask({ title: "modules", spec: "x", project: proj });
  C.startTask(id);
  const m = C.meta(id);
  const link = path.join(m.cwd, "node_modules");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readlinkSync(link), path.join(proj, "node_modules"));
  assert.ok(fs.existsSync(path.join(link, "left-pad", "index.js")));
  assert.equal(sh(m.cwd, "status", "--porcelain"), "", "the link does not show as a change");
  const exclude = fs.readFileSync(path.resolve(m.cwd, sh(m.cwd, "rev-parse", "--git-path", "info/exclude")), "utf8");
  assert.ok(exclude.split("\n").includes("/node_modules"));

  await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), "the run to end");
  fs.writeFileSync(path.join(m.cwd, "b.txt"), "b\n");
  const sha = C.commitWorktree(id);
  assert.match(sha, /^[0-9a-f]{4,}$/);
  const committed = sh(m.cwd, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  assert.deepEqual(committed, ["b.txt"], "node_modules is never committed");
  assert.equal(C.commitWorktree(id), null, "nothing left to commit");
});

test("nested packages get their node_modules linked too, and git ignores those links", async () => {
  process.env.FOREMAN_TEST_SLEEP = "0";
  const proj = repo("wt-nested", { "a.txt": "a\n", "package.json": "{}\n", ".gitignore": "node_modules/\n" });
  for (const rel of ["bench", "tools/x"]) {
    fs.mkdirSync(path.join(proj, rel), { recursive: true });
    fs.writeFileSync(path.join(proj, rel, "package.json"), "{}\n");
  }
  sh(proj, "add", "-A");
  commit(proj, "packages");
  for (const rel of ["node_modules", "bench/node_modules", "tools/x/node_modules", "docs/node_modules"]) {
    fs.mkdirSync(path.join(proj, rel, "dep"), { recursive: true });
    fs.writeFileSync(path.join(proj, rel, "dep", "index.js"), "module.exports = 1;\n");
  }
  // docs/ has no package.json, so its node_modules is not a package's.
  assert.deepEqual(C.nodeModulesDirs(proj), ["bench/node_modules", "node_modules", "tools/x/node_modules"]);

  const id = C.createTask({ title: "nested modules", spec: "x", project: proj });
  C.startTask(id);
  const m = C.meta(id);
  for (const rel of ["node_modules", "bench/node_modules", "tools/x/node_modules"]) {
    const link = path.join(m.cwd, rel);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), `${rel} is linked`);
    assert.equal(fs.readlinkSync(link), path.join(proj, rel));
  }
  assert.ok(!fs.existsSync(path.join(m.cwd, "docs", "node_modules")));
  assert.equal(sh(m.cwd, "status", "--porcelain"), "", "no link shows as a change");

  await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), "the run to end");
  fs.writeFileSync(path.join(m.cwd, "bench", "b.txt"), "b\n");
  C.commitWorktree(id);
  const committed = sh(m.cwd, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  assert.deepEqual(committed, ["bench/b.txt"], "no node_modules link is committed");
});

test("a reopened round reuses the round-1 folder once merge has removed it", async () => {
  const proj = repo("wt-reopen");
  const first = path.join(proj, ".foreman", "wt", "tre1");
  assert.equal(C.reopenPath(proj, "tre1", 2), first, "free: the round-1 path");
  fs.mkdirSync(first, { recursive: true });
  assert.equal(C.reopenPath(proj, "tre1", 2), path.join(proj, ".foreman", "wt", "tre1-r2"), "taken: a round folder");
});

test("a task's own model pin wins over the env and the router, and reaches the context cap", () => {
  const id = C.createTask({ title: "pinned", spec: "x", project: repo("wt-pin"), model: "meta/muse-ember-1.1" });
  assert.equal(C.meta(id).pinnedModel, "meta/muse-ember-1.1");
  assert.equal(C.builderModel(Date.now(), null, "meta/muse-ember-1.1"), `meta/muse-ember-1.1${C.BUILDER_VARIANT ? `#${C.BUILDER_VARIANT}` : ""}`);
  assert.equal(C.builderModel(Date.now(), "low", "meta/muse-ember-1.1"), "meta/muse-ember-1.1#low");
  const cfg = JSON.parse(C.builderConfigText(400000, "meta/muse-ember-1.1"));
  assert.ok(cfg.providers.meta.models["muse-ember-1.1"], "the pinned model gets the context cap");
});
