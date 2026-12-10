// src/watch.js replay: a restarted watcher must not replay taken events that
// are stale (task merged/discarded/gone, done superseded by a new run, or a
// question already answered). Dropped taken files are deleted.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const WATCH = path.join(here, "..", "src", "watch.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-watch-replay-")));
const home = path.join(base, "home");
const takenDir = path.join(home, "taken");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function repo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], { cwd: dir });
  return fs.realpathSync(dir);
}
const a = repo("a");

function writeMeta(id, fields = {}, files = {}) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
    id, title: `task ${id}`, mode: "build", project: a, plannerSession: "ses_me",
    created: "2026-12-09T10:00:00.000Z", ...fields,
  }));
  for (const [f, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  }
  return dir;
}
function takenFile(id, event, takenBy = "ses_me") {
  fs.mkdirSync(takenDir, { recursive: true });
  fs.writeFileSync(path.join(takenDir, `${id}.json`), JSON.stringify({
    id, takenBy, takenAt: new Date(Date.now() - 1000).toISOString(), ...event,
  }));
}
const taken = () => { try { return fs.readdirSync(takenDir).filter((f) => f.endsWith(".json")).sort(); } catch { return []; } };
const clearTaken = () => fs.rmSync(takenDir, { recursive: true, force: true });
const rmTask = (id) => fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });

test.after(() => fs.rmSync(base, { recursive: true, force: true }));

function watch() {
  const child = spawn(process.execPath, [WATCH, "--project", a, "--session", "ses_me", "--consume"], {
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true", FOREMAN_WATCH_MS: "150" },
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

// Start a watcher, let the startup replay pass, then stop it in the test.
async function replayLines() {
  const w = watch();
  try {
    await w.waitFor((l) => l.type === "board");
    await sleep(400);
    return w.lines.filter((l) => l.type === "replay");
  } finally { w.child.stdin.end(); await w.exited; }
}

test("a merged task's taken events are not replayed, and their files are deleted", async () => {
  clearTaken();
  writeMeta("tmerged", { state: "merged" });
  takenFile("m_done", { task: "tmerged", kind: "done", summary: "done tmerged" });
  takenFile("m_stalled", { task: "tmerged", kind: "stalled", text: "stalled" });
  const rps = await replayLines();
  assert.equal(rps.length, 0, "no replay line when every event is stale");
  assert.deepEqual(taken(), [], "dropped taken files are deleted");
  rmTask("tmerged");
});

test("a discarded task's taken events are not replayed", async () => {
  clearTaken();
  writeMeta("tdiscarded", { state: "discarded" });
  takenFile("d_done", { task: "tdiscarded", kind: "done", summary: "done tdiscarded" });
  takenFile("d_stopped", { task: "tdiscarded", kind: "stopped", text: "stopped" });
  const rps = await replayLines();
  assert.equal(rps.length, 0);
  assert.deepEqual(taken(), []);
  rmTask("tdiscarded");
});

test("a done event of a task running again is not replayed", async () => {
  clearTaken();
  writeMeta("trunning", { state: "running", runStarted: new Date().toISOString(), exitReported: false });
  takenFile("run_done", { task: "trunning", kind: "done", summary: "old done" });
  const rps = await replayLines();
  assert.equal(rps.length, 0, "the planner already replied; the old DONE is stale");
  assert.deepEqual(taken(), [], "the dropped file is deleted");
  rmTask("trunning");
});

test("a done event of a task still in state done IS replayed", async () => {
  clearTaken();
  writeMeta("tdone", { state: "done" });
  takenFile("ok_done", { task: "tdone", kind: "done", summary: "done tdone" });
  const rps = await replayLines();
  assert.equal(rps.length, 1);
  assert.deepEqual(rps[0].events.map((e) => e.id), ["ok_done"]);
  assert.deepEqual(taken(), ["ok_done.json"], "a kept event's file stays for the next restart");
  rmTask("tdone");
});

test("an event whose task meta is missing is dropped", async () => {
  clearTaken();
  rmTask("tghost");
  takenFile("g_done", { task: "tghost", kind: "done", summary: "done tghost" });
  const rps = await replayLines();
  assert.equal(rps.length, 0);
  assert.deepEqual(taken(), []);
});

test("an answered question is dropped, an open one is kept", async () => {
  clearTaken();
  const now = new Date().toISOString();
  writeMeta("tanswered", { state: "running", runStarted: now, exitReported: false }, {
    "questions/q1.json": { question: "Answered?", options: [], my_default: "y", t: now },
    "answers/q1.json": { text: "yes", t: now },
  });
  writeMeta("topen", { state: "running", runStarted: now, exitReported: false }, {
    "questions/q2.json": { question: "Open?", options: [], my_default: "n", t: now },
  });
  takenFile("q_answered", { task: "tanswered", kind: "question", qid: "q1", question: "Answered?" });
  takenFile("q_open", { task: "topen", kind: "question", qid: "q2", question: "Open?" });
  const rps = await replayLines();
  assert.equal(rps.length, 1);
  assert.deepEqual(rps[0].events.map((e) => e.id), ["q_open"]);
  assert.deepEqual(taken(), ["q_open.json"], "only the dropped file is deleted");
  rmTask("tanswered"); rmTask("topen");
});

test("a stalled event of a task still running is kept", async () => {
  clearTaken();
  writeMeta("tstalled", { state: "running", runStarted: new Date().toISOString(), exitReported: false });
  takenFile("s_stalled", { task: "tstalled", kind: "stalled", text: "no step for a while" });
  const rps = await replayLines();
  assert.equal(rps.length, 1);
  assert.deepEqual(rps[0].events.map((e) => e.id), ["s_stalled"]);
  assert.deepEqual(taken(), ["s_stalled.json"]);
  rmTask("tstalled");
});

// ── staleTaken as a unit (watch.js must be importable without running) ──
async function loadStaleTaken() {
  process.env.FOREMAN_HOME = home;
  process.env.FOREMAN_OPENCODE = "/bin/true";
  const mod = await import(WATCH);
  assert.equal(typeof mod.staleTaken, "function");
  return mod.staleTaken;
}

test("staleTaken: done is stale only while the task runs again (incl. visual-review done)", async () => {
  const staleTaken = await loadStaleTaken();
  for (const state of ["running", "queued", "starting", "reviewing"]) {
    writeMeta("tunit", { state });
    assert.equal(staleTaken({ task: "tunit", kind: "done" }), true, `done while ${state}`);
    // The visual-review DONE is a done event carrying e.review (review.js surface).
    assert.equal(staleTaken({ task: "tunit", kind: "done", review: { outcome: "VISUAL REVIEW (Flash: PASS)" } }), true, `review done while ${state}`);
  }
  for (const state of ["done", "stopped", "failed"]) {
    writeMeta("tunit", { state });
    assert.equal(staleTaken({ task: "tunit", kind: "done" }), false, `done while ${state} is kept`);
    assert.equal(staleTaken({ task: "tunit", kind: "done", review: { outcome: "VISUAL REVIEW (Flash: PASS)" } }), false, `review done while ${state} is kept`);
  }
  rmTask("tunit");
});

test("staleTaken: merged/discarded drops every kind, missing meta drops, other kinds of live tasks stay", async () => {
  const staleTaken = await loadStaleTaken();
  for (const state of ["merged", "discarded"]) {
    writeMeta("tunit", { state });
    for (const kind of ["done", "question", "stalled", "stopped", "user_action"]) {
      assert.equal(staleTaken({ task: "tunit", kind, qid: "q1" }), true, `${kind} of a ${state} task`);
    }
  }
  rmTask("tunit");
  assert.equal(staleTaken({ task: "tunit", kind: "done" }), true, "missing meta");
  assert.equal(staleTaken({ kind: "done" }), true, "no task");
  assert.equal(staleTaken(null), true, "no event");

  writeMeta("tunit", { state: "running" });
  for (const kind of ["stalled", "stopped", "user_action"]) {
    assert.equal(staleTaken({ task: "tunit", kind }), false, `${kind} of a running task is kept`);
  }
  rmTask("tunit");
});

test("staleTaken: a question is stale only when its answer file exists", async () => {
  const staleTaken = await loadStaleTaken();
  const now = new Date().toISOString();
  writeMeta("tunit", { state: "running", runStarted: now }, {
    "questions/q1.json": { question: "?", options: [], my_default: "y", t: now },
    "answers/q1.json": { text: "yes", t: now },
  });
  assert.equal(staleTaken({ task: "tunit", kind: "question", qid: "q1" }), true, "answered");
  assert.equal(staleTaken({ task: "tunit", kind: "question", qid: "q2" }), false, "no answer file: kept");
  assert.equal(staleTaken({ task: "tunit", kind: "question" }), false, "no qid: cannot tell, kept");
  assert.equal(staleTaken({ task: "tunit", kind: "question", qid: "../q1" }), false, "unsafe qid: kept, no path lookup");
  rmTask("tunit");
});
