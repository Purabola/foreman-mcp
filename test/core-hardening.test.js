// Hardening tests for src/core.js: settling an exit once, stop reasons, dead
// builders, commits, task ids, locks, temp files, dead dependencies and
// run-scoped questions. No real builder runs: FOREMAN_OPENCODE is a script
// that records each run and exits.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-hard-")));
process.env.FOREMAN_HOME = path.join(base, "home");
delete process.env.FOREMAN_MODEL;
delete process.env.FOREMAN_MAX_PARALLEL;
delete process.env.FOREMAN_PARALLEL_SCOPE;

const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$FOREMAN_EXIT.runs"
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(25); }
  assert.fail(`timed out waiting for ${label}`);
}
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const inboxFor = (id) => fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json"))
  .map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => e?.task === id);
// One line per run holds the flags (the message itself may span lines).
const runsOf = (id) => { try { return fs.readFileSync(path.join(C.taskDir(id), "exit.runs"), "utf8").split("\n").filter((l) => l.includes("--session ")); } catch { return []; } };
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// A queued-forever build task (its dependency never exists), then put into
// the state a test needs, with a worktree folder under .foreman/wt/.
const project = path.join(base, "proj");
fs.mkdirSync(project, { recursive: true });
function buildTask(fields = {}) {
  const id = C.createTask({ title: "t", spec: "x", project, depends_on: ["tnever"] });
  const cwd = path.join(project, ".foreman", "wt", id);
  fs.mkdirSync(cwd, { recursive: true });
  C.setMeta(id, { cwd, branch: `foreman/${id}`, ...fields });
  return id;
}
// A pid that is certainly dead.
function deadPid() {
  const r = spawn("true"); const pid = r.pid;
  return new Promise((res) => r.on("exit", () => res(pid)));
}
function liveBuilder() {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  child.unref();
  return child.pid;
}

// ── 1. one exit is settled once ──

test("settling the same exit twice restarts the builder for a queued note only once", async () => {
  const runStarted = ago(60_000);
  const id = buildTask({ state: "running", runStarted, exitReported: false });
  C.addNote(id, "also do Y", "reply");
  fs.writeFileSync(path.join(C.taskDir(id), "exit"), "0");
  const snapshot = C.meta(id); // what two sweepers both read
  C.settleExit(snapshot);
  C.settleExit(snapshot);
  await until(() => runsOf(id).length >= 1, "the restarted run");
  await sleep(200);
  assert.equal(runsOf(id).length, 1, "exactly one restart");
  assert.equal(inboxFor(id).length, 0, "no stopped event");
});

test("settling the same exit twice without done sends exactly one event", () => {
  const id = buildTask({ state: "running", runStarted: ago(60_000), exitReported: false });
  fs.writeFileSync(path.join(C.taskDir(id), "exit"), "1");
  const snapshot = C.meta(id);
  C.settleExit(snapshot);
  C.settleExit(snapshot);
  assert.equal(C.meta(id).state, "stopped");
  assert.equal(inboxFor(id).length, 1, "exactly one stopped event");
});

test("a held settle lock makes another sweeper leave the exit alone", () => {
  const id = buildTask({ state: "running", runStarted: ago(60_000), exitReported: false });
  fs.writeFileSync(path.join(C.taskDir(id), "exit"), "1");
  const lock = path.join(C.taskDir(id), "settle.lock");
  fs.writeFileSync(lock, String(process.pid)); // a live holder
  try {
    C.settleExit(C.meta(id));
    assert.equal(C.meta(id).state, "running", "the holder settles it, not us");
    assert.equal(inboxFor(id).length, 0);
  } finally { fs.rmSync(lock, { force: true }); }
  C.settleExit(C.meta(id));
  assert.equal(C.meta(id).state, "stopped");
});

// ── 2. the stop reason is there before the grace period ──

test("stopTask records the stop reason before it waits, so a sweep in the grace period does not restart", async () => {
  const pid = liveBuilder();
  const id = buildTask({ state: "running", pid, runStarted: ago(60_000), exitReported: false });
  C.addNote(id, "queued follow-up", "reply");
  const stopping = C.stopTask(id, "stopped", 900);
  assert.equal(C.meta(id).stopReason, "stopped", "written at once");
  // The builder's exit lands while stopTask waits; a sweep sees it.
  fs.writeFileSync(path.join(C.taskDir(id), "exit"), "143");
  C.sweepExits();
  await stopping;
  assert.equal(C.meta(id).state, "stopped");
  assert.equal(runsOf(id).length, 0, "no restart for the queued note");
  assert.equal(inboxFor(id).length, 0, "a stop is no crash: no 'ended without done' event");
  try { process.kill(-pid, "SIGKILL"); } catch {}
});

// ── 3. a builder that died without an exit file ──

test("a running task whose builder process is gone is settled", async () => {
  const id = buildTask({ state: "running", pid: await deadPid(), runStarted: ago(60_000), exitReported: false });
  C.sweepExits();
  const m = C.meta(id);
  assert.equal(m.state, "stopped");
  assert.equal(m.exitCode, "builder process gone");
  const evs = inboxFor(id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, "stopped");
  C.sweepExits();
  assert.equal(inboxFor(id).length, 1, "settled once");
});

test("a just-started run with no pid alive yet is not judged", async () => {
  const id = buildTask({ state: "running", pid: await deadPid(), runStarted: ago(2_000), exitReported: false });
  C.sweepExits();
  assert.equal(C.meta(id).state, "running");
  assert.ok(!fs.existsSync(path.join(C.taskDir(id), "exit")));
  C.setMeta(id, { state: "stopped", exitReported: true });
});

// ── 4. commit failures ──

function gitWorktree(name) {
  const root = path.join(base, name);
  fs.mkdirSync(root, { recursive: true });
  sh(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  sh(root, "add", "-A");
  sh(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  const id = C.createTask({ title: "commit", spec: "x", project: root, depends_on: ["tnever"] });
  const wt = path.join(root, ".foreman", "wt", id);
  sh(root, "worktree", "add", "-q", "-b", `foreman/${id}`, wt);
  C.setMeta(id, { cwd: wt, branch: `foreman/${id}`, state: "running", runStarted: ago(60_000), exitReported: false });
  return { root, wt, id };
}

test("a failing pre-commit hook does not keep the builder's work out of the commit", () => {
  const { root, wt, id } = gitWorktree("hooked");
  const hooks = path.join(root, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho no >&2\nexit 1\n");
  fs.chmodSync(path.join(hooks, "pre-commit"), 0o755);
  sh(root, "config", "commit.gpgsign", "true"); // and no key: signing must be off
  fs.writeFileSync(path.join(wt, "work.txt"), "from the builder\n");
  const sha = C.commitWorktree(id);
  assert.match(sha, /^[0-9a-f]{4,}$/);
  assert.equal(sh(wt, "status", "--porcelain"), "", "nothing is left uncommitted");
  assert.deepEqual(sh(wt, "show", "--name-only", "--format=", "HEAD").split("\n"), ["work.txt"]);
  assert.equal(C.commitWorktree(id), null, "nothing left to commit");
});

test("a real commit error throws with git's message, and settling still finishes", () => {
  const { wt, id } = gitWorktree("locked");
  fs.writeFileSync(path.join(wt, "work.txt"), "from the builder\n");
  const gitDir = sh(wt, "rev-parse", "--git-dir");
  const lock = path.join(path.resolve(wt, gitDir), "index.lock");
  fs.writeFileSync(lock, "");
  try {
    assert.throws(() => C.commitWorktree(id), /could not commit the work of .*index\.lock/s);
    fs.writeFileSync(path.join(C.taskDir(id), "done.json"), JSON.stringify({ summary: "did it" }));
    fs.writeFileSync(path.join(C.taskDir(id), "exit"), "0");
    C.settleExit(C.meta(id));
    assert.equal(C.meta(id).state, "done", "the settle went on after the commit error");
  } finally { fs.rmSync(lock, { force: true }); }
  assert.ok(fs.existsSync(path.join(wt, "work.txt")), "the work is still there");
});

test("commitWorktree on a removed worktree is nothing to commit, not an error", () => {
  const id = buildTask({ state: "merged" });
  fs.rmSync(C.meta(id).cwd, { recursive: true, force: true });
  assert.equal(C.commitWorktree(id), null);
});

// ── 7. task ids ──

test("3000 tasks made at once get 3000 ids", () => {
  const ids = new Set();
  for (let i = 0; i < 3000; i++) ids.add(C.createTask({ title: "many", spec: "x", project, depends_on: ["tnever"] }));
  assert.equal(ids.size, 3000);
  for (const id of ids) fs.rmSync(C.taskDir(id), { recursive: true, force: true });
});

test("a clashing task id is drawn again", () => {
  const taken = buildTask();
  const real = C.taskIds.next;
  const queue = [taken, "tfreshid0001"];
  C.taskIds.next = () => queue.shift() ?? real();
  try {
    const id = C.createTask({ title: "clash", spec: "x", project, depends_on: ["tnever"] });
    assert.equal(id, "tfreshid0001");
    assert.equal(C.meta(taken).title, "t", "the old task is untouched");
  } finally { C.taskIds.next = real; }
});

// ── 11. locks ──

test("a lock holds its owner's pid; a dead owner's lock is taken over", async () => {
  const file = path.join(base, "a.lock");
  assert.equal(C.takeLock(file), true);
  assert.equal(fs.readFileSync(file, "utf8"), String(process.pid));
  assert.equal(C.takeLock(file), false, "held by a live pid");
  fs.writeFileSync(file, String(await deadPid()));
  assert.equal(C.takeLock(file), true, "its owner is dead");
  fs.writeFileSync(file, "");
  assert.equal(C.takeLock(file), false, "no pid and young: still held");
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(file, old, old);
  assert.equal(C.takeLock(file), true, "no pid and over a minute old: stale");
  fs.rmSync(file, { force: true });
});

test("a lock in a missing folder is refused, not retried for ever", () => {
  assert.equal(C.takeLock(path.join(base, "no", "such", "dir", "x.lock")), false);
});

// ── 12. small crash paths ──

test("setMeta on an unknown task throws instead of writing a patch-only meta", () => {
  assert.throws(() => C.setMeta("tnosuchtask", { state: "running" }), /unknown task tnosuchtask/);
  assert.ok(!fs.existsSync(C.taskDir("tnosuchtask")));
});

test("the queue survives a task without a created time, and a plan without steps", () => {
  const others = [buildTask({ state: "queued" }), buildTask({ state: "queued" })];
  const id = buildTask({ state: "queued" });
  const m = C.meta(id); delete m.created;
  C.writeJSON(path.join(C.taskDir(id), "meta.json"), m);
  assert.doesNotThrow(() => C.scheduleQueue());
  for (const t of [id, ...others]) C.setMeta(t, { state: "discarded" });
  C.writePlan(project, { goal: "g" });
  assert.equal(C.advancePlan(project, "s1", "start"), "");
});

test("runBuilder refuses a missing folder before spawning", () => {
  const id = C.createTask({ title: "scout", spec: "x", project: path.join(base, "gone"), mode: "scout", depends_on: ["tnever"] });
  assert.throws(() => C.runBuilder(id, "go"), /does not exist/);
  assert.equal(C.meta(id).state, "queued");
});

// ── 9. reopen rounds stay allowed ──

test("a reopen round's folder counts as a builder worktree", () => {
  const m = { project, cwd: C.reopenPath(project, "tro", 2) };
  assert.equal(C.inBuilderWorktrees(m), true);
  assert.equal(C.inBuilderWorktrees({ project, cwd: project }), false);
  assert.equal(C.inBuilderWorktrees({ project, cwd: path.join(project, ".foreman", "wt") }), false);
  assert.equal(C.inBuilderWorktrees({ project, cwd: path.join(project, ".foreman", "wt-other", "x") }), false);
});

// ── 13. temp files ──

test("writeJSON leaves no temp file, and cleans up when the rename fails", () => {
  const dir = path.join(base, "json");
  fs.mkdirSync(dir, { recursive: true });
  C.writeJSON(path.join(dir, "a.json"), { a: 1 });
  assert.deepEqual(fs.readdirSync(dir), ["a.json"]);
  fs.mkdirSync(path.join(dir, "b.json")); // a folder in the way: rename fails
  assert.throws(() => C.writeJSON(path.join(dir, "b.json"), { b: 1 }));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["a.json", "b.json"], "the temp file is removed");
});

// ── 14. dead dependencies ──

test("a task whose dependency was discarded is marked blocked and the planner told once", () => {
  const dep = buildTask({ state: "discarded" });
  const id = C.createTask({ title: "after", spec: "x", project, depends_on: [dep] });
  C.scheduleQueue();
  C.scheduleQueue();
  let m = C.meta(id);
  assert.equal(m.state, "queued");
  assert.equal(m.depBlocked, true);
  assert.match(m.waiting, new RegExp(`^blocked: dependency ${dep} is discarded`));
  const evs = inboxFor(id);
  assert.equal(evs.length, 1, "one event");
  assert.equal(evs[0].kind, "stopped");
  assert.equal(evs[0].text, `Cannot start: dependency ${dep} is discarded. Discard this task or re-delegate.`);

  // The dependency comes back (re-queued): no longer dead.
  C.setMeta(dep, { state: "queued" });
  C.scheduleQueue();
  m = C.meta(id);
  assert.equal(m.depBlocked, false);
  assert.match(m.waiting, /^waiting for /);
  C.setMeta(id, { state: "discarded" });
  C.setMeta(dep, { state: "discarded" });
});

test("a failed dependency, or a build dependency stopped with no branch, blocks too", () => {
  const failed = buildTask({ state: "failed" });
  assert.match(C.blockedBy({ depends_on: [failed] }), /^blocked: dependency .* is failed/);
  const stopped = buildTask({ state: "stopped", branch: null });
  assert.match(C.blockedBy({ depends_on: [stopped] }), /^blocked: dependency .* is stopped/);
  const resumable = buildTask({ state: "stopped" });
  assert.match(C.blockedBy({ depends_on: [resumable] }), /^waiting for /, "a stopped task with a branch can still be replied to");
});

// ── 15. questions of the current run ──

test("an unanswered question from an earlier run does not hide a stall", () => {
  const pid = liveBuilder();
  const id = buildTask({ state: "running", pid, runStarted: ago(10 * 60_000), progressAt: ago(10 * 60_000), exitReported: false });
  const dir = C.taskDir(id);
  fs.mkdirSync(path.join(dir, "questions"), { recursive: true });
  C.writeJSON(path.join(dir, "questions", "q1.json"), { question: "old?", t: ago(20 * 60_000) });
  try {
    C.sweepExits();
    const evs = inboxFor(id).filter((e) => e.kind === "stalled");
    assert.equal(evs.length, 1, "the stall is reported");
    // A question asked in this run does hold the stall report back.
    C.writeJSON(path.join(dir, "questions", "q2.json"), { question: "new?", t: ago(60_000) });
    C.setMeta(id, { stallReported: null });
    C.sweepExits();
    assert.equal(inboxFor(id).filter((e) => e.kind === "stalled").length, 1, "no second stall while waiting on q2");
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    C.setMeta(id, { state: "stopped", exitReported: true });
  }
});
