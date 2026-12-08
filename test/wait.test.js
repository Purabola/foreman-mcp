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
