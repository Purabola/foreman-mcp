// src/watch.js as a child process: board lines, and --consume taking only its
// own project's inbox events, only while its session owns the project.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "watch.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-watch-")));
const home = path.join(base, "home");

function repo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], { cwd: dir });
  return fs.realpathSync(dir);
}
function task(id, project) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", state: "done", project, created: "2026-12-09T10:00:00.000Z" }));
}
function event(id, taskId) {
  fs.mkdirSync(path.join(home, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(home, "inbox", `${id}.json`), JSON.stringify({ id, task: taskId, kind: "done", summary: `done ${taskId}` }));
}
const ownerFile = (project) => path.join(home, "owners", `${crypto.createHash("sha1").update(project).digest("hex").slice(0, 12)}.json`);
function setOwner(project, session, at = new Date().toISOString()) {
  fs.mkdirSync(path.join(home, "owners"), { recursive: true });
  fs.writeFileSync(ownerFile(project), JSON.stringify({ session, at }));
}
const inbox = () => fs.readdirSync(path.join(home, "inbox")).sort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const a = repo("a");
const b = repo("b");
task("ta", a);
task("tb", b);
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

// Start the watcher; collect its NDJSON lines.
function watch(extra = [], { session = "ses_me", env = {} } = {}) {
  const child = spawn(process.execPath, [WATCH, "--project", a, "--session", session, ...extra], {
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true", FOREMAN_WATCH_MS: "150", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  readline.createInterface({ input: child.stdout }).on("line", (l) => lines.push(JSON.parse(l)));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  async function waitFor(pred, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const hit = lines.find(pred); if (hit) return hit; await sleep(50); }
    throw new Error(`no matching line; got ${JSON.stringify(lines)}`);
  }
  return { child, lines, exited, waitFor };
}

test("consume takes only its project's events, only while it owns the project", async () => {
  event("e1", "ta");
  event("e2", "tb");
  setOwner(a, "ses_someone_else");
  const w = watch(["--consume"]);
  try {
    const board = await w.waitFor((l) => l.type === "board");
    assert.equal(board.project, a);
    assert.deepEqual(board.tasks.map((t) => t.id), ["ta"]);
    assert.equal(board.owner.session, "ses_someone_else");
    await sleep(600); // several ticks
    assert.deepEqual(inbox(), ["e1.json", "e2.json"], "another session owns it: nothing taken");
    assert.equal(w.lines.filter((l) => l.type === "events").length, 0);

    setOwner(a, "ses_me");
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["ta"]);
    assert.match(ev.text, /^DONE ta \(task ta\)\nSummary: done ta/);
    assert.deepEqual(inbox(), ["e2.json"], "project b's event stays");
    // The owner change shows on the board too.
    await w.waitFor((l) => l.type === "board" && l.owner?.session === "ses_me");

    // A later event for this project comes as its own events line.
    event("e3", "ta");
    await w.waitFor((l) => l.type === "events" && l.events.some((e) => e.id === "e3"));
    assert.deepEqual(inbox(), ["e2.json"]);
    assert.equal(w.lines.filter((l) => l.type === "events").length, 2, "no event is delivered twice");
  } finally {
    w.child.stdin.end();
  }
  assert.equal(await w.exited, 0, "exits when stdin closes");
});

test("without --consume it never takes events, and the owner heartbeat refreshes at", async () => {
  for (const f of inbox()) fs.rmSync(path.join(home, "inbox", f));
  event("e4", "ta");
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  setOwner(a, "ses_me", old);
  const w = watch();
  try {
    await w.waitFor((l) => l.type === "board");
    await sleep(500);
    assert.deepEqual(inbox(), ["e4.json"]);
    const o = JSON.parse(fs.readFileSync(ownerFile(a), "utf8"));
    assert.equal(o.session, "ses_me");
    assert.ok(Date.parse(o.at) > Date.parse(old) + 60_000, "the owner's watcher refreshed at");
  } finally {
    w.child.kill("SIGTERM");
  }
  assert.equal(await w.exited, 0, "exits on SIGTERM");
});

test("a bad inbox file or task file does not crash it", async () => {
  for (const f of inbox()) fs.rmSync(path.join(home, "inbox", f));
  fs.writeFileSync(path.join(home, "inbox", "bad.json"), "{nope");
  fs.mkdirSync(path.join(home, "tasks", "tjunk"), { recursive: true });
  fs.writeFileSync(path.join(home, "tasks", "tjunk", "meta.json"), "garbage");
  event("e5", "ta");
  setOwner(a, "ses_me");
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.id), ["e5"]);
    assert.deepEqual(inbox(), [], "the unreadable file is cleared, as wait_any does");
    assert.equal(w.child.exitCode, null, "still running");
  } finally {
    w.child.stdin.end();
  }
  assert.equal(await w.exited, 0);
});

test("missing arguments exit with a usage line", async () => {
  const child = spawn(process.execPath, [WATCH, "--project", a], { env: { ...process.env, FOREMAN_HOME: home } });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 2);
});

test("events follow the task's planner session, not the project claim", async () => {
  const mk = (id, session) => {
    const dir = path.join(home, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", state: "done", project: a, created: "2026-12-09T10:00:00.000Z", plannerSession: session }));
  };
  for (const f of fs.readdirSync(path.join(home, "inbox"))) fs.rmSync(path.join(home, "inbox", f));
  mk("tmine", "ses_me");
  mk("tother", "ses_other");
  event("s1", "tmine");
  event("s2", "tother");
  setOwner(a, "ses_me"); // we own the project, yet must not take ses_other's event
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["tmine"]);
    await sleep(400);
    assert.deepEqual(inbox(), ["s2.json"], "the other session's event stays for its own planner");

    setOwner(a, "ses_other"); // someone else owns the project: our own task's event still comes to us
    event("s3", "tmine");
    await w.waitFor((l) => l.type === "events" && l.events.some((e) => e.id === "s3"));
    assert.deepEqual(inbox(), ["s2.json"]);
  } finally { w.child.stdin.end(); await w.exited; }
});

const writeMeta = (id, fields, files = {}) => {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", project: a, created: "2026-12-09T10:00:00.000Z", ...fields }));
  for (const [f, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  }
};
const clearInbox = () => { for (const f of inbox()) fs.rmSync(path.join(home, "inbox", f)); };

test("the open questions with an events line are only those of tasks this session takes", async () => {
  clearInbox();
  const now = new Date().toISOString();
  writeMeta("tq_mine", { state: "running", plannerSession: "ses_me", runStarted: now, exitReported: false }, {
    "questions/qm.json": { question: "Mine to answer?", options: [], my_default: "y", t: now } });
  writeMeta("tq_other", { state: "running", plannerSession: "ses_other", runStarted: now, exitReported: false }, {
    "questions/qo.json": { question: "Not yours?", options: [], my_default: "n", t: now } });
  setOwner(a, "ses_me");
  event("q1", "tmine");
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.match(ev.text, /Mine to answer\?/);
    assert.doesNotMatch(ev.text, /Not yours\?/);
  } finally {
    w.child.stdin.end(); await w.exited;
    for (const id of ["tq_mine", "tq_other"]) fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
  }
});

test("a watcher without --consume leaves builder exits for the consuming one", async () => {
  clearInbox();
  writeMeta("texit", { state: "running", exitReported: false, cwd: a }, { exit: "0" });
  const w = watch();
  try {
    await w.waitFor((l) => l.type === "board");
    await sleep(600);
    const m = JSON.parse(fs.readFileSync(path.join(home, "tasks", "texit", "meta.json"), "utf8"));
    assert.equal(m.state, "running", "not settled by a peer watcher");
    assert.deepEqual(inbox(), []);
  } finally {
    w.child.stdin.end(); await w.exited;
    fs.rmSync(path.join(home, "tasks", "texit"), { recursive: true, force: true });
  }
});

test("the same error is printed again after a tick without errors", async () => {
  const tasks = path.join(home, "tasks");
  const w = watch();
  try {
    await w.waitFor((l) => l.type === "board");
    const errors = () => w.lines.filter((l) => l.type === "error" && /board failed/.test(l.message)).length;
    fs.chmodSync(tasks, 0o000);
    await sleep(500);
    assert.equal(errors(), 1, "printed once while it lasts");
    fs.chmodSync(tasks, 0o755);
    await sleep(400);
    fs.chmodSync(tasks, 0o000);
    await sleep(500);
    assert.equal(errors(), 2, "printed again when it comes back");
  } finally {
    fs.chmodSync(tasks, 0o755);
    w.child.stdin.end(); await w.exited;
  }
});

test("--alias: events of tasks stamped with an id the session had before /clear come at once", async () => {
  clearInbox();
  writeMeta("talias", { state: "done", plannerSession: "ses_before_clear" });
  setOwner(a, "ses_me");
  event("al1", "talias");
  const w = watch(["--alias", "ses_before_clear", "--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["talias"]);
    assert.deepEqual(inbox(), []);
  } finally {
    w.child.stdin.end(); await w.exited;
    fs.rmSync(path.join(home, "tasks", "talias"), { recursive: true, force: true });
  }
});

test("a subagent's tasks are left to its own wait_any, even though it shares this session's id", async () => {
  clearInbox();
  writeMeta("tsub", { state: "done", plannerSession: "ses_me", plannerAgent: "agent-1" });
  writeMeta("tmain", { state: "done", plannerSession: "ses_me" });
  setOwner(a, "ses_me");
  event("sb1", "tsub");
  event("sb2", "tmain");
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["tmain"]);
    await sleep(400);
    assert.deepEqual(inbox(), ["sb1.json"]);
  } finally {
    w.child.stdin.end(); await w.exited;
    for (const id of ["tsub", "tmain"]) fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
  }
});

test("a watcher that does not own the project takes only its own session's events", async () => {
  clearInbox();
  writeMeta("town", { state: "done", plannerSession: "ses_me" });
  writeMeta("tlegacy", { state: "done" }); // no planner session: the owner's
  setOwner(a, "ses_owner");
  event("pe1", "town");
  event("pe2", "tlegacy");
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["town"]);
    await sleep(400);
    assert.deepEqual(inbox(), ["pe2.json"]);
  } finally {
    w.child.stdin.end(); await w.exited;
    for (const id of ["town", "tlegacy"]) fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
  }
});

test("a board is printed again when the owner's claim goes stale, though nothing else changed", async () => {
  clearInbox();
  // Fresh for about one more second (FRESH_MS is 2 minutes), then stale.
  setOwner(a, "ses_dead_owner", new Date(Date.now() - 119_000).toISOString());
  const w = watch();
  try {
    await w.waitFor((l) => l.type === "board");
    const boards = () => w.lines.filter((l) => l.type === "board").length;
    assert.equal(boards(), 1);
    await sleep(1800);
    assert.equal(boards(), 2, "the stale owner is news for a peer");
    await sleep(500);
    assert.equal(boards(), 2, "printed once, not every tick");
  } finally { w.child.stdin.end(); await w.exited; }
});

// ── taken events and replay ──
const takenDir = path.join(home, "taken");
const taken = () => { try { return fs.readdirSync(takenDir).filter((f) => f.endsWith(".json")).sort(); } catch { return []; } };
const clearTaken = () => fs.rmSync(takenDir, { recursive: true, force: true });
function takenFile(id, taskId, takenBy, takenAt) {
  fs.mkdirSync(takenDir, { recursive: true });
  fs.writeFileSync(path.join(takenDir, `${id}.json`), JSON.stringify({ id, task: taskId, kind: "done", summary: `done ${taskId}`, takenAt, takenBy }));
}

test("taken events move to taken/ with takenAt and takenBy, and a restarted watcher replays them", async () => {
  clearInbox(); clearTaken();
  writeMeta("ttake", { state: "done", plannerSession: "ses_me" });
  setOwner(a, "ses_me");
  event("tk1", "ttake");
  const before = Date.now();
  let w = watch(["--consume"]);
  try {
    await w.waitFor((l) => l.type === "events" && l.events.some((e) => e.id === "tk1"));
    assert.equal(w.lines.filter((l) => l.type === "replay").length, 0, "nothing to replay at first start");
    assert.deepEqual(inbox(), []);
    assert.deepEqual(taken(), ["tk1.json"]);
    const kept = JSON.parse(fs.readFileSync(path.join(takenDir, "tk1.json"), "utf8"));
    assert.equal(kept.id, "tk1");
    assert.equal(kept.summary, "done ttake");
    assert.equal(kept.takenBy, "ses_me");
    assert.match(kept.takenAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(Date.parse(kept.takenAt) >= before - 1000);
  } finally { w.child.stdin.end(); await w.exited; }

  w = watch(["--consume"]);
  try {
    const rp = await w.waitFor((l) => l.type === "replay");
    assert.equal(w.lines[0].type, "replay", "the replay line comes first");
    assert.deepEqual(rp.events.map((e) => e.id), ["tk1"]);
    assert.match(rp.text, /^DONE ttake \(task ttake\)\nSummary: done ttake/);
    await w.waitFor((l) => l.type === "board");
    await sleep(400);
    assert.equal(w.lines.filter((l) => l.type === "replay").length, 1, "one replay line, only at start");
    assert.equal(w.lines.filter((l) => l.type === "events").length, 0, "a replay is not an events line");
  } finally {
    w.child.stdin.end(); await w.exited;
    fs.rmSync(path.join(home, "tasks", "ttake"), { recursive: true, force: true });
  }
});

test("replay holds exactly this session's (and its aliases') recent events, oldest first", async () => {
  clearInbox(); clearTaken();
  writeMeta("trp", { state: "done", plannerSession: "ses_me" });
  setOwner(a, "ses_me");
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  takenFile("r_new", "trp", "ses_me", ago(1_000));
  takenFile("r_old", "trp", "ses_me", ago(60_000));
  takenFile("r_alias", "trp", "ses_before_clear", ago(30_000));
  takenFile("r_other", "trp", "ses_other", ago(1_000));
  takenFile("r_expired", "trp", "ses_me", ago(11 * 60_000));
  const w = watch(["--alias", "ses_before_clear", "--consume"]);
  try {
    const rp = await w.waitFor((l) => l.type === "replay");
    assert.deepEqual(rp.events.map((e) => e.id), ["r_old", "r_alias", "r_new"]);
    assert.equal(rp.events[0].takenBy, "ses_me");
    assert.equal(rp.text.split("\n\n---\n\n").length, 3);
    await w.waitFor((l) => l.type === "board");
    assert.ok(!taken().includes("r_expired.json"), "the expired file is pruned");
    assert.ok(taken().includes("r_other.json"), "another session's recent file stays");
  } finally { w.child.stdin.end(); await w.exited; }

  // Another session's watcher replays only its own; a session with none prints no line.
  const o = watch(["--consume"], { session: "ses_other" });
  const n = watch(["--consume"], { session: "ses_nobody" });
  const r = watch([]); // no --consume: never a replay
  try {
    const rp = await o.waitFor((l) => l.type === "replay");
    assert.deepEqual(rp.events.map((e) => e.id), ["r_other"]);
    await n.waitFor((l) => l.type === "board");
    await r.waitFor((l) => l.type === "board");
    await sleep(400);
    assert.equal(n.lines.filter((l) => l.type === "replay").length, 0);
    assert.equal(r.lines.filter((l) => l.type === "replay").length, 0);
  } finally {
    for (const x of [o, n, r]) { x.child.stdin.end(); await x.exited; }
    fs.rmSync(path.join(home, "tasks", "trp"), { recursive: true, force: true });
    clearTaken();
  }
});

test("taken files older than FOREMAN_TAKEN_MS are pruned every tick", async () => {
  clearInbox(); clearTaken();
  takenFile("p_now", "ta", "ses_other", new Date().toISOString());
  fs.writeFileSync(path.join(takenDir, "p_bad.json"), "{nope");
  const old = new Date(Date.now() - 5_000);
  fs.utimesSync(path.join(takenDir, "p_bad.json"), old, old);
  const w = watch([], { env: { FOREMAN_TAKEN_MS: "500" } });
  try {
    await w.waitFor((l) => l.type === "board");
    assert.deepEqual(taken(), ["p_now.json"], "an unreadable old file goes at once; a fresh one stays");
    const end = Date.now() + 3000;
    while (taken().length && Date.now() < end) await sleep(50);
    assert.deepEqual(taken(), [], "pruned once older than FOREMAN_TAKEN_MS");
  } finally { w.child.stdin.end(); await w.exited; clearTaken(); }
});
