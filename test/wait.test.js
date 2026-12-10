// Tests for the open-question safety net in src/server.js: wait_any shows every
// question that has no answer file yet, so a cancelled MCP call cannot lose one.
// No builder is ever started: the task folder is written by hand with state
// running, and only the exported helpers are used.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Fresh foreman home (and a harmless OpenCode path) before the imports below.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-wait-home-"));
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";

// core.js reads FOREMAN_HOME at load time; server.js must not start the server
// on import (it checks whether it is the entry point).
const wait = await import("../src/server.js");

const TASK = "t1wait";
const dir = path.join(home, "tasks", TASK);
fs.mkdirSync(path.join(dir, "questions"), { recursive: true });
fs.mkdirSync(path.join(dir, "answers"), { recursive: true });
fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
  id: TASK, title: "wait test task", mode: "build", state: "running",
  project: home, files: [], created: "2026-01-01T00:00:00.000Z", session: "ses_test",
  progress: "thinking about it",
}));
// One question with no answer, one already answered.
fs.writeFileSync(path.join(dir, "questions", "qopen.json"), JSON.stringify({
  question: "Which green?", options: ["moss", "lime"], my_default: "moss", t: "2026-01-01T00:01:00.000Z",
}));
fs.writeFileSync(path.join(dir, "questions", "qdone.json"), JSON.stringify({
  question: "Which font?", options: ["A", "B"], my_default: "A", t: "2026-01-01T00:02:00.000Z",
}));
fs.writeFileSync(path.join(dir, "answers", "qdone.json"), JSON.stringify({
  text: "B", by: "OPUS", t: "2026-01-01T00:03:00.000Z",
}));

test("openQuestions lists only questions with no answer file", () => {
  const open = wait.openQuestions();
  assert.deepEqual(open.map((q) => q.qid), ["qopen"]);
  assert.equal(open[0].task, TASK);
  assert.equal(open[0].question, "Which green?");
});

test("fresh task folders with no questions directory are ignored", () => {
  const other = path.join(home, "tasks", "t2noquestions");
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "meta.json"), JSON.stringify({ id: "t2noquestions", title: "no questions", state: "running" }));
  assert.deepEqual(wait.openQuestions().map((q) => q.qid), ["qopen"]);
});

test("openQuestionsText lists the open question in the QUESTION event format", () => {
  const text = wait.openQuestionsText();
  assert.match(text, /^OPEN QUESTIONS \(not answered yet\):/);
  assert.match(text, /question_id qopen/);
  assert.match(text, /Which green\?/);
  assert.match(text, /Options: moss \| lime/);
  assert.match(text, /Builder's default: moss/);
  assert.match(text, /answer\(task_id="t1wait", question_id="qopen"/);
  assert.doesNotMatch(text, /qdone/);
  assert.doesNotMatch(text, /Which font\?/);
});

test("openQuestionsText does not repeat a question already returned as an event", () => {
  const asEvent = [{ kind: "question", task: TASK, qid: "qopen" }];
  assert.equal(wait.openQuestionsText(asEvent), "");
  // A non-question event for the same task does not hide the question.
  const other = [{ kind: "done", task: TASK, summary: "looks fine" }];
  assert.match(wait.openQuestionsText(other), /question_id qopen/);
});

test("waitingLine reports the newest open question instead of the progress text", () => {
  const running = [{ id: TASK, title: "wait test task", state: "running", progress: "thinking about it" }];
  const line = wait.waitingLine(running, wait.openQuestions());
  assert.match(line, new RegExp(`waiting for your answer to qopen`));
  assert.doesNotMatch(line, /thinking about it/);
  assert.match(line, /Call wait_any again\.$/);
});

test("waitingLine keeps the progress text when nothing is open", () => {
  const running = [{ id: "t9", title: "other task", state: "running", progress: "reading the code" }];
  const line = wait.waitingLine(running, []);
  assert.match(line, /t9 \(other task, reading the code\)/);
  assert.doesNotMatch(line, /waiting for your answer/);
});

test("waitingLine keeps the queued reason for queued tasks", () => {
  const running = [{ id: "t8", title: "waiting task", state: "queued", waiting: "files busy: a.js" }];
  assert.match(wait.waitingLine(running, []), /queued: files busy: a\.js/);
});

// ── inbox claims and who takes an event (src/events.js) ──
const E = await import("../src/events.js");
const O = await import("../src/owner.js");

test("claimEvents: only one reader wins a file; release and drop do what they say", () => {
  const box = fs.mkdtempSync(path.join(home, "box-"));
  const f1 = path.join(box, "1-a.json");
  const f2 = path.join(box, "2-b.json");
  fs.writeFileSync(f1, JSON.stringify({ id: "1-a", task: TASK, kind: "done" }));
  fs.writeFileSync(f2, "{not json");
  const first = E.claimEvents([f1, f2]);
  assert.equal(first.length, 2);
  assert.equal(first[0].e.kind, "done");
  assert.equal(first[1].e, null, "unreadable files are claimed too, with e null");
  assert.deepEqual(E.claimEvents([f1, f2]), [], "a second reader gets nothing");
  assert.deepEqual(fs.readdirSync(box).filter((f) => f.endsWith(".json")), [], "claimed files leave every *.json listing");
  E.releaseClaims(first.slice(0, 1));
  assert.ok(fs.existsSync(f1), "released back to the inbox");
  E.dropClaims(first.slice(1));
  assert.deepEqual(fs.readdirSync(box).sort(), ["1-a.json"]);
});

test("recoverStaleClaims puts back claims older than 5 minutes only", () => {
  const box = fs.mkdtempSync(path.join(home, "box-"));
  const stale = path.join(box, "3-c.json.4242.claim");
  const fresh = path.join(box, "4-d.json.4242.claim");
  fs.writeFileSync(stale, "{}");
  fs.writeFileSync(fresh, "{}");
  const old = new Date(Date.now() - 6 * 60_000);
  fs.utimesSync(stale, old, old);
  assert.deepEqual(E.recoverStaleClaims(box), ["3-c.json"]);
  assert.deepEqual(fs.readdirSync(box).sort(), ["3-c.json", "4-d.json.4242.claim"]);
});

test("mayTake: own session yes, no session by the caller's rule, another session only when orphaned", () => {
  const proj = fs.mkdtempSync(path.join(home, "proj-"));
  const m = { id: "tx", project: proj, plannerSession: "ses_A" };
  const old = { t: new Date(Date.now() - 2 * 60_000).toISOString() };
  const fresh = { t: new Date().toISOString() };
  assert.equal(E.mayTake(fresh, m, "ses_A"), true);
  assert.equal(E.mayTake(fresh, { id: "ty", project: proj }, "ses_B", { isOwner: true }), true);
  assert.equal(E.mayTake(fresh, { id: "ty", project: proj }, "ses_B", { isOwner: false }), false);
  // Session A ended: B, a planner of the same project, takes the old event, never the fresh one.
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj, anyPlanner: true }), true);
  assert.equal(E.mayTake(fresh, m, "ses_B", { root: proj, anyPlanner: true }), false);
  assert.equal(E.mayTake(old, m, "ses_B", { root: home, anyPlanner: true }), false, "another project's planner never");
  // The age also comes from the file name when the event has no t.
  assert.equal(E.mayTake({}, m, "ses_B", { root: proj, anyPlanner: true, file: `${Date.now() - 120_000}-abc.json` }), true);
  // A watcher takes it only as the fresh owner.
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj }), false);
  O.claim(proj, "ses_B");
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj }), true);
  // Session A's plugin still owns the project: A is alive, leave it.
  O.claim(proj, "ses_A");
  assert.equal(E.mayTake(old, m, "ses_B", { root: proj, anyPlanner: true }), false);
});
