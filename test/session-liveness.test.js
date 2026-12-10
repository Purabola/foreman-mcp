// Fixes from the second review of the review-fix branch: events and adoption go
// by planner session liveness (not event age), the owner claim covers the ids a
// session had before /clear, subagents are told to wait themselves, dead
// dependencies are found at any depth and reported once, the board's open
// question is limited to the current run, merge reads porcelain output right,
// OpenCode run by an interpreter is never killed, reply cannot lose a note to a
// settle, commit hooks run (and their failure is reported), costs are priced
// per run route, and each run gets its own over-budget flag.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-liveness-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";
delete process.env.FOREMAN_MAX_PARALLEL;
delete process.env.CLAUDE_CODE_SESSION_ID;

const C = await import("../src/core.js");
const O = await import("../src/owner.js");
const S = await import("../src/sessions.js");
const E = await import("../src/events.js");
const ops = await import("../src/ops.js");
const B = await import("../src/board.js");
const srv = await import("../src/server.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let n = 0;
function repo() {
  const dir = path.join(base, `p${n += 1}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  return dir;
}
function task(id, fields = {}) {
  const dir = C.taskDir(id);
  fs.mkdirSync(dir, { recursive: true });
  C.writeJSON(path.join(dir, "meta.json"), { id, title: `task ${id}`, mode: "build", state: "done", files: [], depends_on: [], created: C.now(), ...fields });
  return id;
}
// A pid that is not running: a finished child's.
const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
const old = { t: new Date(Date.now() - 5 * 60_000).toISOString() };

// ── liveness ──

test("a session is alive while its heartbeat's pid runs; a dead pid or an old heartbeat is not", () => {
  S.beat("ses_live");
  assert.equal(S.sessionAlive("ses_live"), true);
  C.writeJSON(path.join(S.SESSIONS, "ses_dead.json"), { session: "ses_dead", pid: deadPid, at: C.now() });
  assert.equal(S.sessionAlive("ses_dead"), false);
  C.writeJSON(path.join(S.SESSIONS, "ses_ancient.json"), { session: "ses_ancient", pid: process.pid, at: new Date(Date.now() - S.STALE_MS - 1000).toISOString() });
  assert.equal(S.sessionAlive("ses_ancient"), false, "a reused pid cannot keep it alive for ever");
  assert.equal(S.sessionAlive("ses_never"), false);
  S.end("ses_live");
  assert.equal(S.sessionAlive("ses_live"), false, "a clean exit removes the heartbeat");
});

test("mayTake: a live but busy session keeps its events however old; an ended one gives them up", () => {
  const proj = repo();
  const m = { id: "tlive", project: proj, plannerSession: "ses_busy" };
  S.beat("ses_busy");
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj, anyPlanner: true }), false, "wait_any of another session");
  O.claim(proj, "ses_B");
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj }), false, "the fresh owner's watcher");
  // The session ended (its server is gone): now another planner of the project may take them.
  C.writeJSON(path.join(S.SESSIONS, "ses_busy.json"), { session: "ses_busy", pid: deadPid, at: C.now() });
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj, anyPlanner: true }), true);
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj }), true);
  assert.equal(E.mayTake({ t: C.now() }, m, "ses_B", { root: proj, anyPlanner: true }), false, "still debounced by age");
  // A plugin of that session owns the project, under an alias: alive.
  O.claim(proj, "ses_new_id", ["ses_busy"]);
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj, anyPlanner: true }), false);
  // The watcher of that session takes them at once through the alias.
  assert.equal(E.mayTake({ t: C.now() }, m, ["ses_new_id", "ses_busy"], { root: proj }), true);
});

test("adopt: Opus takes over a task only when its own planner session has ended", () => {
  const proj = repo();
  const id = task("tadopt", { project: proj, plannerSession: "ses_owner_alive" });
  S.beat("ses_owner_alive");
  process.env.CLAUDE_CODE_SESSION_ID = "ses_other";
  try {
    ops.adopt(id, "OPUS");
    assert.equal(C.meta(id).plannerSession, "ses_owner_alive", "a live session keeps its task");
    S.end("ses_owner_alive");
    ops.adopt(id, "OPUS");
    assert.equal(C.meta(id).plannerSession, "ses_other", "an ended one's task is adopted");
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID; }
});

// ── /clear and subagents ──

test("the owner claim keeps its aliases across heartbeats, and covers them", () => {
  const proj = repo();
  O.claim(proj, "ses_2", ["ses_1", "ses_2", "", 5]);
  assert.deepEqual(O.readOwner(proj).aliases, ["ses_1"]);
  assert.equal(O.refresh(proj, "ses_2"), true);
  assert.deepEqual(O.readOwner(proj).aliases, ["ses_1"]);
  assert.equal(O.ownerCovers(O.readOwner(proj), "ses_1"), true);
  assert.equal(O.ownerCovers(O.readOwner(proj), "ses_3"), false);
});

test("pluginWakes matches an MCP server that kept its pre-/clear id; the text tells subagents to wait themselves", () => {
  const proj = repo();
  O.claim(proj, "ses_after_clear", ["ses_server"]);
  assert.equal(srv.pluginWakes(proj, "ses_server"), true);
  assert.equal(srv.pluginWakes(proj, "ses_after_clear"), true);
  assert.equal(srv.pluginWakes(proj, "ses_stranger"), false);
  assert.equal(srv.nextStepText(false, "Call wait_any."), "Call wait_any.");
  const text = srv.nextStepText(true);
  assert.match(text, /end your turn/);
  assert.match(text, /subagent[^.]*call wait_any/);
});

// ── dependencies ──

test("a dependency dead further down the chain blocks every task after it, and each is told once", () => {
  const proj = repo();
  task("tA", { project: proj, state: "failed" });
  task("tB", { project: proj, state: "queued", depends_on: ["tA"] });
  task("tC", { project: proj, state: "queued", depends_on: ["tB"] });
  assert.deepEqual(C.deadDependency(C.meta("tC")), { id: "tB", state: "blocked by tA (failed)" });
  const events = () => fs.readdirSync(C.INBOX).map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => ["tB", "tC"].includes(e?.task));
  // Another process holds tC's queue lock: it tells the planner, not us.
  const lock = path.join(C.taskDir("tC"), "queue.lock");
  fs.writeFileSync(lock, String(process.pid));
  C.scheduleQueue();
  assert.deepEqual(events().map((e) => e.task), ["tB"]);
  fs.rmSync(lock);
  C.scheduleQueue();
  C.scheduleQueue();
  const evs = events();
  assert.deepEqual(evs.map((e) => e.task).sort(), ["tB", "tC"], "one event each, however often the queue runs");
  assert.match(evs.find((e) => e.task === "tC").text, /dependency tB is blocked by tA \(failed\)/);
  assert.equal(C.meta("tC").depBlocked, true, "wait_any leaves it out of its running set");
});

// ── board ──

test("the board's open question is only one of the current run", () => {
  const runStarted = new Date(Date.now() - 60_000).toISOString();
  const id = task("tboardq", { state: "running", runStarted });
  const qd = path.join(C.taskDir(id), "questions");
  fs.mkdirSync(qd, { recursive: true });
  C.writeJSON(path.join(qd, "qold.json"), { question: "From the last run?", t: new Date(Date.now() - 3_600_000).toISOString(), forUser: true });
  assert.equal(B.openQuestionOf(C.meta(id)), null);
  assert.equal(B.taskCard(C.meta(id)).ui, "building");
  C.writeJSON(path.join(qd, "qnew.json"), { question: "This run?", t: C.now() });
  assert.equal(B.openQuestionOf(C.meta(id)).qid, "qnew");
  assert.equal(B.openQuestionOf(id).qid, "qnew", "an id still works");
});

// ── merge ──

test("dirtyWorktree reads the first porcelain entry whole: foreman's own files never count", () => {
  const wt = repo();
  fs.writeFileSync(path.join(wt, "opencode.json"), "{}\n");
  git(wt, "add", "-A");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "config");
  fs.writeFileSync(path.join(wt, "opencode.json"), '{"x":1}\n'); // " M opencode.json", the only entry
  const m = { cwd: wt, project: path.join(base, "elsewhere") };
  assert.deepEqual(ops.dirtyWorktree(m), []);
  fs.writeFileSync(path.join(wt, "new file.txt"), "x");
  assert.deepEqual(ops.dirtyWorktree(m), ["new file.txt"], "names with spaces come unquoted");
  assert.deepEqual(C.statusPaths(wt), ["opencode.json", "new file.txt"]);
});

// ── processes ──

test("OpenCode run as a script by node or bun is protected; a builder's node test is not", () => {
  assert.equal(C.protectedProcess("node", "node /usr/local/lib/node_modules/opencode-ai/bin/opencode run --format json"), true);
  assert.equal(C.protectedProcess("/opt/homebrew/bin/bun", "/opt/homebrew/bin/bun /Users/x/.bun/bin/opencode run -m x"), true);
  assert.equal(C.protectedProcess("node", "node --no-warnings /Users/x/.npm/_npx/1/node_modules/opencode-ai/bin/opencode run"), true);
  assert.equal(C.protectedProcess("node", "node /Users/x/code/p/.foreman/wt/t1/test/opencode.test.js"), false);
  assert.equal(C.protectedProcess("node", "node /Users/x/code/p/.foreman/wt/t1/node_modules/.bin/vitest run"), false);
});

// ── reply and settle ──

test("reply waits for a settle in progress, so its follow-up is never lost", async () => {
  const proj = repo();
  const id = task("treply", { project: proj, mode: "scout", state: "running", cwd: proj, session: "ses_foremanx", agent: "scout", runStarted: C.now() });
  const lock = path.join(C.taskDir(id), "settle.lock");
  fs.writeFileSync(lock, String(process.pid)); // a settle holds the lock
  const pending = ops.reply({ task: id, text: "Also check the README.", by: "OPUS" });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(C.readNotes(id).length, 0, "nothing queued while the settle runs");
  // The settle ends: it saw no note and set the final state.
  C.setMeta(id, { state: "done", exitReported: true });
  fs.rmSync(lock);
  const out = await pending;
  assert.match(out, /^Sent to treply; it is running again/);
  assert.ok(C.readNotes(id).every((x) => x.delivered), "the follow-up went with the new run");
});

// ── commits ──

function hookedTask(hook) {
  const wt = repo();
  fs.writeFileSync(path.join(wt, ".git", "hooks", "pre-commit"), hook, { mode: 0o755 });
  fs.writeFileSync(path.join(wt, "b.txt"), "builder work\n");
  return task(`thook${n}`, { project: wt, cwd: wt, branch: "main", base: git(wt, "rev-parse", "HEAD") });
}

test("commitWorktree runs the project's pre-commit hook", () => {
  const id = hookedTask("#!/bin/sh\ntouch \"$(git rev-parse --git-dir)/hook-ran\"\n");
  const sha = C.commitWorktree(id);
  assert.ok(sha);
  assert.ok(fs.existsSync(path.join(C.meta(id).cwd, ".git", "hook-ran")));
  assert.equal(C.meta(id).hookFailures, undefined);
  assert.equal(C.hookFailureNote(C.meta(id)), "");
});

test("a failing hook still gets the work committed, and result and merge are told", () => {
  const id = hookedTask("#!/bin/sh\necho 'gitleaks: secret found in b.txt' >&2\nexit 1\n");
  const sha = C.commitWorktree(id);
  assert.ok(sha);
  assert.equal(git(C.meta(id).cwd, "status", "--porcelain"), "", "nothing left uncommitted");
  const note = C.hookFailureNote(C.meta(id));
  assert.match(note, new RegExp(`commit ${sha}`));
  assert.match(note, /--no-verify/);
  assert.match(note, /gitleaks: secret found/);
});

// ── costs ──

test("costs: a task from before the router is a Go plan run; critics are priced at their own route", () => {
  assert.equal(C.taskRoute({}), "go");
  assert.equal(C.taskRoute({ route: null }), null);
  assert.equal(C.taskRoute({ model: "deepseek/deepseek-flash#high" }), "deepseek");
  const tokens = { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  assert.match(C.costText({ cost: 0, tokens }, C.taskRoute({})), /Go plan; ≈\$/);
  // An ember builder (no known price) with a $0 DeepSeek critic: the critic's estimate shows.
  const runs = [{ route: "ember", cost: 0, tokens }, { route: "deepseek", cost: 0, tokens }];
  const c = C.runsCost(runs);
  assert.equal(c.free, 2);
  assert.equal(c.unknown, 1);
  assert.ok(c.api > 0);
  assert.match(C.runsCostText(runs), /2 \$0 runs; ≈\$\d+\.\d{4} at API prices; 1 with no API price known/);
  assert.equal(C.runsCostText([{ route: "deepseek", cost: 0.5, tokens }]), "$0.5000");
});

test("board cost: the builder and each critic run priced at its own route", () => {
  const proj = repo();
  const tokens = { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const step = (cost) => JSON.stringify({ type: "step_finish", part: { cost, tokens: { input: tokens.input } } }) + "\n";
  const id = task("tcost", { project: proj, route: "ember", review: { critics: ["tcost_crit"] } });
  fs.writeFileSync(path.join(C.taskDir(id), "events.jsonl"), step(0));
  task("tcost_crit", { project: proj, mode: "critic", route: "deepseek" });
  fs.writeFileSync(path.join(C.taskDir("tcost_crit"), "events.jsonl"), step(0));
  const expected = C.apiCost(tokens, "deepseek");
  assert.ok(expected > 0);
  assert.equal(Math.round(B.costOf(C.meta(id)) * 1e6), Math.round(expected * 1e6), "the ember builder adds nothing; the critic its DeepSeek estimate");
});

// ── per-run flags ──

test("every run starts with a clean over-budget flag", () => {
  const proj = repo();
  const id = task("tbudget", { project: proj, mode: "scout", state: "done", cwd: proj, session: "ses_foremany", agent: "scout", budgetReported: C.now() });
  C.runBuilder(id, "go on");
  assert.equal(C.meta(id).budgetReported, null);
});
