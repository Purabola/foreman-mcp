// Tests for move_files: hand file ownership from one open build task to
// another. No builder really runs: FOREMAN_OPENCODE is a no-op script (so a
// steer succeeds) and tasks that must stay queued depend on a nonexistent id.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-move-home-"));
process.env.FOREMAN_HOME = home;
const fakeOpenCode = path.join(home, "fake-opencode.sh");
fs.writeFileSync(fakeOpenCode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
process.env.FOREMAN_OPENCODE = fakeOpenCode;

const C = await import("../src/core.js");
const ops = await import("../src/ops.js");

function repo(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `foreman-move-${name}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "test project\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"], { cwd: dir });
  return dir;
}
const project = repo("project");
const otherProject = repo("other");

let counter = 0;
function makeTask({ files = [], project: proj = project, mode = "build", depends_on = ["tno-such-dependency"] } = {}) {
  const id = C.createTask({ title: `task ${++counter}`, spec: "test task", files, mode, project: proj, depends_on });
  return id;
}
const claimMap = (proj = project) => C.readJSON(path.join(C.CLAIMS, C.projectKey(proj) + ".json"), {});
const noteTexts = (id) => C.readNotes(id).map((n) => n.text);
const logEntries = () => fs.readFileSync(C.LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("move_files moves the files and the claims, with no duplicates", async () => {
  const from = makeTask({ files: ["b.js", "a.js", "x.js"] });
  const to = makeTask({ files: ["d.js", "x.js"] });
  C.claim(from, ["a.js", "x.js"]);

  const result = await ops.moveFiles({ files: ["x.js", "a.js", "a.js"], fromTask: from, toTask: to, by: "OPUS" });

  assert.match(result, new RegExp(`Moved x\\.js, a\\.js from ${from} to ${to}`));
  assert.ok(!result.includes("\n"), "one-paragraph summary");
  assert.deepEqual(C.meta(from).files, ["b.js"]);
  // x.js was already listed on the to-task: added once, a.js appended.
  assert.deepEqual(C.meta(to).files, ["d.js", "x.js", "a.js"]);

  const map = claimMap();
  assert.equal(map["a.js"], to);
  assert.equal(map["x.js"], to);

  assert.ok(logEntries().some((l) => l.kind === "move_files" && l.to === from), "logged for the from-task");
  assert.ok(logEntries().some((l) => l.kind === "move_files" && l.to === to), "logged for the to-task");
});

test("move_files queues the note text on both tasks when they are not running", async () => {
  const from = makeTask({ files: ["a.js"] });
  const to = makeTask({ files: [] });

  await ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: to, note: "keep the public API.", by: "OPUS" });

  const fromNotes = noteTexts(from);
  assert.equal(fromNotes.length, 1);
  assert.match(fromNotes[0], new RegExp(`ARCHITECT: you no longer own a\\.js; ${to} does now\\. Stop editing them\\.`));
  assert.match(fromNotes[0], /revert your changes to those files \(git checkout -- a\.js in your worktree\) unless the note says otherwise\./);
  assert.match(fromNotes[0], /keep the public API\./);
  assert.equal(C.readNotes(from)[0].kind, "note");
  assert.equal(C.peekNotes(from).length, 1, "still queued for the next run");

  const toNotes = noteTexts(to);
  assert.equal(toNotes.length, 1);
  assert.match(toNotes[0], new RegExp(`ARCHITECT: you now own a\\.js \\(moved from ${from}\\)\\.`));
  assert.match(toNotes[0], new RegExp(`${from} may have started on them; do not expect its changes\\.`));
  assert.match(toNotes[0], /keep the public API\./);
  assert.equal(C.peekNotes(to).length, 1, "still queued for the next run");
});

test("move_files steers a running builder instead of queueing", async () => {
  const from = makeTask({ files: ["a.js"] });
  const to = makeTask({ files: [] });
  C.setMeta(from, { state: "running" });

  await ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: to, by: "OPUS" });

  // The fake OpenCode accepts the steer, so nothing is queued for the
  // running task; the queued to-task keeps its note.
  assert.equal(C.peekNotes(from).length, 0);
  assert.equal(C.peekNotes(to).length, 1);
});

test("move_files refuses tasks in different projects and changes nothing", async () => {
  const from = makeTask({ files: ["a.js"] });
  const to = makeTask({ files: [], project: otherProject });

  await assert.rejects(
    () => ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: to, by: "OPUS" }),
    /different projects/,
  );
  assert.deepEqual(C.meta(from).files, ["a.js"]);
  assert.equal(noteTexts(from).length, 0);
  assert.equal(noteTexts(to).length, 0);
});

test("move_files refuses a merged task and changes nothing", async () => {
  const from = makeTask({ files: ["a.js"] });
  const to = makeTask({ files: [] });
  C.setMeta(to, { state: "merged" });

  await assert.rejects(
    () => ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: to, by: "OPUS" }),
    new RegExp(`${to} is merged`),
  );
  assert.deepEqual(C.meta(from).files, ["a.js"]);
  assert.deepEqual(C.meta(to).files, []);
});

test("move_files refuses discarded and failed tasks", async () => {
  for (const state of ["discarded", "failed"]) {
    const from = makeTask({ files: ["a.js"] });
    const to = makeTask({ files: [] });
    C.setMeta(from, { state });
    await assert.rejects(
      () => ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: to, by: "OPUS" }),
      new RegExp(`${from} is ${state}`),
    );
    assert.deepEqual(C.meta(from).files, ["a.js"], `${state}: files unchanged`);
  }
});

test("move_files refuses files the from-task does not own, listing them", async () => {
  const from = makeTask({ files: ["a.js"] });
  const to = makeTask({ files: [] });

  await assert.rejects(
    () => ops.moveFiles({ files: ["a.js", "nope.js", "also-nope.js"], fromTask: from, toTask: to, by: "OPUS" }),
    (e) => {
      assert.match(e.message, /does not own/);
      assert.match(e.message, /nope\.js/);
      assert.match(e.message, /also-nope\.js/);
      return true;
    },
  );
  assert.deepEqual(C.meta(from).files, ["a.js"]);
  assert.deepEqual(C.meta(to).files, []);
});

test("move_files refuses scout tasks, an unknown task, an empty list and the same task twice", async () => {
  const from = makeTask({ files: ["a.js"] });
  const scout = makeTask({ mode: "scout" });
  await assert.rejects(() => ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: scout, by: "OPUS" }), /scout/);
  await assert.rejects(() => ops.moveFiles({ files: ["a.js"], fromTask: "tnosuchtask", toTask: from, by: "OPUS" }), /unknown task tnosuchtask/);
  await assert.rejects(() => ops.moveFiles({ files: [], fromTask: from, toTask: scout, by: "OPUS" }), /at least one file/);
  await assert.rejects(() => ops.moveFiles({ files: ["a.js"], fromTask: from, toTask: from, by: "OPUS" }), /different tasks/);
});

test("move_files reconsiders a queued task waiting on a moved file", async () => {
  const from = makeTask({ files: ["moved.js"] });
  const to = makeTask({ files: [] });
  C.setMeta(from, { state: "running" });
  C.claim(from, ["moved.js"]);

  const waiter = C.createTask({ title: "waiter", spec: "test task", files: ["moved.js"], mode: "build", project });
  assert.match(C.blockedBy(C.meta(waiter)), /files busy: moved\.js/, "waiting on the from-task's claim");

  await ops.moveFiles({ files: ["moved.js"], fromTask: from, toTask: to, by: "OPUS" });

  // scheduleQueue ran inside move_files: the claim now points at the queued
  // to-task (which does not hold files), so the waiter started.
  assert.equal(C.meta(waiter).state, "running");
  assert.equal(claimMap()["moved.js"], waiter, "the waiter claimed the file on start");
});

test("merge records mergedAt and discard records discardedAt", async () => {
  const t = makeTask();
  await ops.discard({ task: t, by: "OPUS" });
  assert.equal(C.meta(t).state, "discarded");
  assert.ok(Date.parse(C.meta(t).discardedAt), "discardedAt is a timestamp");

  const main = execFileSync("git", ["branch", "--show-current"], { cwd: project, encoding: "utf8" }).trim();
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
  const branch = "foreman/tmove-mergedat";
  execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: project });
  fs.writeFileSync(path.join(project, "merged-at.txt"), "from the builder\n");
  execFileSync("git", ["add", "-A"], { cwd: project });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "build work"], { cwd: project });
  execFileSync("git", ["checkout", "-q", main], { cwd: project });

  const done = makeTask();
  C.setMeta(done, { state: "done", branch, base, cwd: path.join(project, ".foreman", "wt", done) });
  const result = await ops.merge({ taskIds: [done], by: "OPUS" });
  assert.match(result, /merged/);
  assert.equal(C.meta(done).state, "merged");
  assert.ok(Date.parse(C.meta(done).mergedAt), "mergedAt is a timestamp");
});
