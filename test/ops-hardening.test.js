// Hardening tests for src/ops.js: merge never touches the user's staged
// changes, refuses tasks with nothing to merge or a dirty worktree, reply
// re-queues a task that never got a worktree, answer checks its question,
// and Opus adopts tasks of an ended planner session. FOREMAN_OPENCODE is
// /bin/true, so a started "builder" exits at once and does nothing.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-ops-hard-")));
process.env.FOREMAN_HOME = path.join(base, "home");
process.env.FOREMAN_OPENCODE = "/bin/true";
delete process.env.FOREMAN_MAX_PARALLEL;
delete process.env.CLAUDE_CODE_SESSION_ID;

const C = await import("../src/core.js");
const ops = await import("../src/ops.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd, msg) => git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
let n = 0;
function repo() {
  const dir = path.join(base, `p${n += 1}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  commit(dir, "one");
  return dir;
}
const staged = (cwd) => git(cwd, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
const mergeHead = (cwd) => { try { git(cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD"); return true; } catch { return false; } };

// A done build task with a real worktree on foreman/<id>; `write` adds the
// builder's work (committed unless commit is false).
function builtTask(proj, { write = { "b.txt": "from the builder\n" }, commitWork = true, state = "done" } = {}) {
  const id = C.createTask({ title: `task ${n}`, spec: "x", project: proj, depends_on: ["tnever"] });
  const branch = `foreman/${id}`;
  const cwd = path.join(proj, ".foreman", "wt", id);
  C.addExclude(proj, ".foreman/");
  const head = git(proj, "rev-parse", "HEAD");
  git(proj, "worktree", "add", "-q", "-b", branch, cwd, head);
  for (const [f, text] of Object.entries(write)) fs.writeFileSync(path.join(cwd, f), text);
  if (commitWork) { git(cwd, "add", "-A"); commit(cwd, "work"); }
  C.setMeta(id, { state, branch, cwd, base: head, target: "main", started: C.now() });
  return id;
}

test("merge refuses while the project has staged changes, and the staged file survives", async () => {
  const proj = repo();
  const id = builtTask(proj);
  fs.writeFileSync(path.join(proj, "mine.txt"), "the user's staged work\n");
  git(proj, "add", "mine.txt");
  const out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /STOPPED: .*staged changes; commit or unstage them first/);
  assert.deepEqual(staged(proj), ["mine.txt"], "the staged file is still staged");
  assert.equal(fs.readFileSync(path.join(proj, "mine.txt"), "utf8"), "the user's staged work\n");
  assert.equal(C.meta(id).state, "done");
  assert.ok(fs.existsSync(C.meta(id).cwd), "the worktree is kept");
});

test("merge refuses discarded, failed and never-started tasks without touching the checkout", async () => {
  const proj = repo();
  fs.writeFileSync(path.join(proj, "mine.txt"), "staged\n");
  git(proj, "add", "mine.txt");
  const discarded = C.createTask({ title: "gone", spec: "x", project: proj, depends_on: ["tnever"] });
  C.setMeta(discarded, { state: "discarded", branch: null });
  let out = await ops.merge({ taskIds: [discarded], by: "OPUS" });
  assert.match(out, new RegExp(`STOPPED: ${discarded} is discarded: nothing to merge`));
  const failed = C.createTask({ title: "no start", spec: "x", project: proj, depends_on: ["tnever"] });
  C.setMeta(failed, { state: "failed", branch: null, cwd: proj });
  out = await ops.merge({ taskIds: [failed], by: "OPUS" });
  assert.match(out, new RegExp(`STOPPED: ${failed} never started: nothing to merge`));
  const nobranch = C.createTask({ title: "no branch", spec: "x", project: proj, depends_on: ["tnever"] });
  C.setMeta(nobranch, { state: "stopped", branch: null, cwd: proj });
  out = await ops.merge({ taskIds: [nobranch], by: "OPUS" });
  assert.match(out, /never started: nothing to merge/);
  assert.deepEqual(staged(proj), ["mine.txt"], "the staged file is kept");
});

test("a merge git refuses for another reason reports git's own error and changes nothing", async () => {
  const proj = repo();
  const id = builtTask(proj);
  // An untracked file in the checkout that the merge would overwrite.
  fs.writeFileSync(path.join(proj, "b.txt"), "the user's untracked file\n");
  const out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /not merged: git failed \(nothing was changed\)/);
  assert.match(out, /untracked working tree files would be overwritten/);
  assert.doesNotMatch(out, /merge conflict/);
  assert.equal(fs.readFileSync(path.join(proj, "b.txt"), "utf8"), "the user's untracked file\n");
  assert.equal(C.meta(id).state, "done");
});

test("a real conflict says so with the files and aborts the merge", async () => {
  const proj = repo();
  const id = builtTask(proj, { write: { "a.txt": "builder\n" } });
  fs.writeFileSync(path.join(proj, "a.txt"), "user\n");
  git(proj, "add", "-A"); commit(proj, "user change");
  const headBefore = git(proj, "rev-parse", "HEAD");
  const out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /merge conflict in a\.txt, merge aborted/);
  assert.equal(mergeHead(proj), false);
  assert.equal(git(proj, "rev-parse", "HEAD"), headBefore);
  assert.equal(git(proj, "status", "--porcelain"), "");
});

test("a squash conflict is undone and reported as a conflict", async () => {
  const proj = repo();
  const id = builtTask(proj, { write: { "a.txt": "builder\n" } });
  fs.writeFileSync(path.join(proj, "a.txt"), "user\n");
  git(proj, "add", "-A"); commit(proj, "user change");
  const out = await ops.merge({ taskIds: [id], squash: true, by: "OPUS" });
  assert.match(out, /merge conflict in a\.txt, squash undone/);
  assert.equal(git(proj, "status", "--porcelain"), "");
  assert.equal(fs.readFileSync(path.join(proj, "a.txt"), "utf8"), "user\n");
});

test("merge refuses when the worktree could not be committed, and keeps the worktree", async () => {
  const proj = repo();
  const id = builtTask(proj, { write: { "b.txt": "uncommitted\n" }, commitWork: false });
  // commitWorktree skips hooks (--no-verify), so a stale index.lock in the
  // worktree's git dir is what makes foreman's commit of the worktree fail.
  const wt = C.meta(id).cwd;
  const lock = path.resolve(wt, git(wt, "rev-parse", "--git-path", "index.lock"));
  fs.writeFileSync(lock, "");
  try {
    const out = await ops.merge({ taskIds: [id], by: "OPUS" });
    assert.match(out, new RegExp(`STOPPED: ${id}: not merged: its worktree still has uncommitted changes \\(commit failed: [\\s\\S]*\\)\\. The worktree is kept\\.`));
    assert.doesNotMatch(out, /no commits that the checked-out branch lacks/);
  } finally { fs.rmSync(lock, { force: true }); }
  const m = C.meta(id);
  assert.equal(m.state, "done");
  assert.ok(fs.existsSync(path.join(m.cwd, "b.txt")), "the worktree and its work are kept");
  assert.ok(git(proj, "branch", "--list", m.branch).includes(m.branch), "the branch is kept");
});

test("merge of a stopped task works and says it was partial work", async () => {
  const proj = repo();
  const id = builtTask(proj, { state: "stopped" });
  const out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, new RegExp(`${id} merged`));
  assert.match(out, new RegExp(`note: ${id} was stopped without done; merged its partial work`));
  assert.equal(C.meta(id).state, "merged");
});

test("reply to a failed task with no worktree re-queues it and never runs a builder in the project checkout", async () => {
  const proj = repo();
  const id = C.createTask({ title: "failed start", spec: "x", project: proj });
  // A start that failed halfway: state failed, cwd the project, no branch.
  C.setMeta(id, { state: "failed", waiting: "worktree add failed", cwd: proj, branch: null, stopReason: "x" });
  // A fake OpenCode that writes the message it was given, to check the first prompt.
  const argsFile = path.join(base, `args-${id}.txt`);
  const fake = path.join(base, `fake-opencode-${id}.sh`);
  // Only the builder run ("run ... <message>"), not the "service status" check before it.
  fs.writeFileSync(fake, `#!/bin/sh\n[ "$1" = run ] || exit 0\nfor a in "$@"; do last="$a"; done\nprintf '%s' "$last" > "${argsFile}"\n`, { mode: 0o755 });
  process.env.FOREMAN_OPENCODE = fake;
  let out;
  try { out = await ops.reply({ task: id, text: "Try again, please.", by: "OPUS" }); }
  finally { process.env.FOREMAN_OPENCODE = "/bin/true"; }
  assert.equal(out, `Requeued ${id}; foreman will build its worktree and start it (your message goes with it).`);
  const m = C.meta(id);
  assert.notEqual(m.cwd, proj, "the builder runs in a fresh worktree");
  assert.equal(m.branch, `foreman/${id}`);
  assert.ok(fs.existsSync(path.join(m.cwd, ".git")));
  assert.equal(m.stopReason, null);
  // The reply is in the builder's first prompt, not left for a later tool call.
  for (let i = 0; i < 40 && !fs.existsSync(argsFile); i++) await new Promise((r) => setTimeout(r, 50));
  const first = fs.readFileSync(argsFile, "utf8");
  assert.match(first, /SPEC:/);
  assert.match(first, /ARCHITECT NOTE: Try again, please\./);
  assert.ok(C.readNotes(id).some((x) => x.kind === "note" && x.text === "Try again, please." && x.delivered), "marked delivered once started");
});

test("reply to a blocked failed task leaves it queued with no builder", async () => {
  const proj = repo();
  const id = C.createTask({ title: "blocked", spec: "x", project: proj, depends_on: ["tnever"] });
  C.setMeta(id, { state: "failed", cwd: proj, branch: null });
  await ops.reply({ task: id, text: "go", by: "USER" });
  const m = C.meta(id);
  assert.equal(m.state, "queued");
  assert.equal(m.pid, undefined, "no builder process");
  assert.equal(fs.existsSync(path.join(C.taskDir(id), "exit")), false);
});

test("reply to a finished task resets the per-run flags", async () => {
  const proj = repo();
  const id = builtTask(proj);
  C.setMeta(id, { stallReported: C.now(), budgetReported: C.now(), autoRetries: 2, defaults: ["old default"], stopReason: "stopped" });
  const out = await ops.reply({ task: id, text: "one more thing", by: "OPUS" });
  assert.match(out, /running again/);
  const m = C.meta(id);
  assert.equal(m.state, "running");
  assert.equal(m.budgetReported, null);
  assert.equal(m.autoRetries, 0);
  assert.deepEqual(m.defaults, []);
  assert.equal(m.stopReason, null);
});

test("answer refuses unknown and bad question ids, and a second answer", async () => {
  const proj = repo();
  const id = C.createTask({ title: "asks", spec: "x", project: proj, depends_on: ["tnever"] });
  await assert.rejects(ops.answer({ task: id, questionId: "qnope", text: "x", by: "OPUS" }), { message: `No question qnope on ${id}` });
  await assert.rejects(ops.answer({ task: id, questionId: "../meta", text: "x", by: "OPUS" }), /No question/);
  assert.equal(fs.existsSync(path.join(C.taskDir(id), "answers", "qnope.json")), false);
  fs.mkdirSync(path.join(C.taskDir(id), "questions"), { recursive: true });
  C.writeJSON(path.join(C.taskDir(id), "questions", "q1.json"), { question: "?", options: [], my_default: "a", t: C.now() });
  C.inbox(id, "question", { qid: "q1", question: "?" });
  assert.equal(await ops.answer({ task: id, questionId: "q1", text: "first", by: "OPUS" }), "Answer sent.");
  await assert.rejects(ops.answer({ task: id, questionId: "q1", text: "second", by: "USER" }), /already answered/);
  assert.equal(C.readJSON(path.join(C.taskDir(id), "answers", "q1.json")).text, "first", "the first answer stays");
  const pending = fs.readdirSync(C.INBOX).map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => e?.task === id && e.kind === "question");
  assert.equal(pending.length, 0, "the answered question's inbox event is dropped");
});

test("Opus acting on a task adopts it for its session; the user never does", async () => {
  const proj = repo();
  process.env.CLAUDE_CODE_SESSION_ID = "A";
  const id = C.createTask({ title: "adopt", spec: "x", project: proj, depends_on: ["tnever"] });
  assert.equal(C.meta(id).plannerSession, "A");
  C.setMeta(id, { state: "failed", branch: null, cwd: proj });
  try {
    process.env.CLAUDE_CODE_SESSION_ID = "B";
    await ops.reply({ task: id, text: "user says hi", by: "USER" });
    assert.equal(C.meta(id).plannerSession, "A", "USER does not adopt");
    C.setMeta(id, { state: "failed" });
    await ops.reply({ task: id, text: "opus says hi", by: "OPUS" });
    assert.equal(C.meta(id).plannerSession, "B");
    process.env.CLAUDE_CODE_SESSION_ID = "C";
    await ops.stop({ task: id, by: "OPUS" });
    assert.equal(C.meta(id).plannerSession, "C", "stop adopts too");
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID; }
});
