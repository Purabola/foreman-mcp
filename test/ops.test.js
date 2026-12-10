// Tests for src/ops.js: the planner operations shared by the MCP server and the
// web dashboard. No builder is ever started: every task depends on a nonexistent
// task id, so the queue never picks it up.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Point foreman at a fresh home (and a harmless OpenCode path) before imports.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-ops-home-"));
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";

const C = await import("../src/core.js");
const ops = await import("../src/ops.js");

// A temp git repo with one commit, so tasks have a real project.
const project = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-ops-project-"));
execFileSync("git", ["init", "-q"], { cwd: project });
fs.writeFileSync(path.join(project, "README.md"), "test project\n");
execFileSync("git", ["add", "-A"], { cwd: project });
execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"], { cwd: project });

let counter = 0;
function makeTask(title = `task ${++counter}`) {
  return C.createTask({
    title,
    spec: "test task",
    files: [],
    mode: "build",
    project,
    depends_on: ["tno-such-dependency"], // never starts, so no builder runs
  });
}

// A builder question on task t, as ask_architect writes it.
function ask(t, qid) {
  fs.mkdirSync(path.join(C.taskDir(t), "questions"), { recursive: true });
  C.writeJSON(path.join(C.taskDir(t), "questions", `${qid}.json`), { question: "?", options: [], my_default: "a", t: C.now() });
}

function readLog() {
  return fs.readFileSync(C.LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function inboxEvents(task) {
  return fs.readdirSync(C.INBOX)
    .map((f) => C.readJSON(path.join(C.INBOX, f)))
    .filter((e) => e && e.task === task);
}

test("answer() writes the answer file with by and logs from USER", async () => {
  const t = makeTask();
  ask(t, "q123");
  const result = await ops.answer({ task: t, questionId: "q123", text: "keep non-ASCII", by: "USER" });
  assert.equal(result, "Answer sent.");

  const answered = C.readJSON(path.join(C.taskDir(t), "answers", "q123.json"));
  assert.equal(answered.text, "keep non-ASCII");
  assert.equal(answered.by, "USER");
  assert.ok(answered.t);

  const entry = readLog().find((l) => l.to === t && l.kind === "answer");
  assert.ok(entry, "an answer log entry exists");
  assert.equal(entry.from, "USER");
  assert.equal(entry.text, "keep non-ASCII");
  assert.equal(entry.qid, "q123");
});

test("answer() by USER adds a user_action inbox event", async () => {
  const t = makeTask();
  ask(t, "q9");
  await ops.answer({ task: t, questionId: "q9", text: "use the default", by: "USER" });
  const ev = inboxEvents(t).find((e) => e.kind === "user_action");
  assert.ok(ev, "user_action event exists");
  assert.match(ev.text, /USER answered q9: use the default/);
});

test("answer() by OPUS does not add a user_action event", async () => {
  const t = makeTask();
  ask(t, "q1");
  await ops.answer({ task: t, questionId: "q1", text: "opus answer", by: "OPUS" });
  const ev = inboxEvents(t).find((e) => e.kind === "user_action");
  assert.equal(ev, undefined);
});

test("answer() with notify: false logs it but adds no user_action event", async () => {
  const t = makeTask();
  ask(t, "q5");
  assert.equal(await ops.answer({ task: t, questionId: "q5", text: "from the card", by: "USER", notify: false }), "Answer sent.");
  assert.ok(readLog().some((l) => l.to === t && l.kind === "answer" && l.qid === "q5"));
  assert.equal(inboxEvents(t).find((e) => e.kind === "user_action"), undefined);
});

test("answer() refuses a question the task does not have", async () => {
  const t = makeTask();
  await assert.rejects(() => ops.answer({ task: t, questionId: "q404", text: "x", by: "USER" }), { message: `No question q404 on ${t}` });
});

test("note() on a queued task saves the note for its first prompt", async () => {
  const t = makeTask();
  const result = await ops.note({ task: t, text: "heads up", by: "USER" });
  assert.equal(result, `${t} has not started yet; the note is saved and goes into its first prompt.`);
  assert.match(C.takeNotes(t), /heads up/);
});

test("message() on a queued task goes the reply() path", async () => {
  const t = makeTask();
  await assert.rejects(
    () => ops.message({ task: t, text: "hello", by: "USER" }),
    { message: `${t} is queued.` },
  );
});

test("discard() of a queued task sets state discarded and logs it", async () => {
  const t = makeTask();
  const result = await ops.discard({ task: t, by: "USER" });
  assert.equal(result, `Discarded ${t}.`);
  assert.equal(C.meta(t).state, "discarded");

  const entry = readLog().find((l) => l.to === t && l.kind === "discarded");
  assert.ok(entry, "a discarded log entry exists");
  assert.equal(entry.from, "USER");

  const ev = inboxEvents(t).find((e) => e.kind === "user_action");
  assert.ok(ev);
  assert.match(ev.text, /USER discarded/);
});

test("stop() on a non-running task returns the not-running text", async () => {
  const t = makeTask();
  const result = await ops.stop({ task: t, by: "USER" });
  assert.equal(result, `${t} is queued, not running`);
});

test("merge() records the merge commit in the task meta", async () => {
  // A real branch with one commit on top of the project's first commit, and a
  // task whose meta points at it: no builder and no worktree are needed.
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const branch = "foreman/tmerge";
  execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: project });
  fs.writeFileSync(path.join(project, "merged.txt"), "from the builder\n");
  execFileSync("git", ["add", "-A"], { cwd: project });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "build work"], { cwd: project });
  execFileSync("git", ["checkout", "-q", "-"], { cwd: project });

  const t = makeTask("merge me");
  C.setMeta(t, { state: "done", branch, base, cwd: path.join(project, ".foreman", "wt", t) });

  const result = await ops.merge({ taskIds: [t], by: "USER" });
  assert.match(result, /merged/);

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const m = C.meta(t);
  assert.equal(m.state, "merged");
  assert.equal(m.mergeCommit, head);
  assert.match(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: project, encoding: "utf8" }), /merge me/);
});

test("merge() refuses a branch with nothing to merge and keeps it", async () => {
  // The builder wrote its file into the project checkout by absolute path, so
  // its own branch has no commits beyond the target.
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const branch = "foreman/tempty";
  execFileSync("git", ["branch", branch], { cwd: project });
  fs.writeFileSync(path.join(project, "stray.txt"), "written outside the worktree\n");

  const t = makeTask("empty branch");
  C.setMeta(t, { state: "done", branch, base, files: ["stray.txt"], cwd: path.join(project, ".foreman", "wt", t) });

  const result = await ops.merge({ taskIds: [t], by: "USER" });
  assert.match(result, /STOPPED: .*nothing to merge/);
  assert.match(result, /stray\.txt/);

  assert.equal(C.meta(t).state, "done", "the task is not marked merged");
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim(), base, "no merge commit");
  assert.ok(execFileSync("git", ["branch", "--list", branch], { cwd: project, encoding: "utf8" }).includes(branch), "the branch is kept");
  fs.rmSync(path.join(project, "stray.txt"));
});
