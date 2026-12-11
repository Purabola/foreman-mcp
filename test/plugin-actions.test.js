// Plugin actions: snapshot.js own/disown/answer/note, and the planner tool
// ask_user (through a real MCP client). An answer the user sends reaches the
// builder's wait_answer like any answer. No builder runs.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-actions-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";
const env = { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true" };

const C = await import("../src/core.js");
const O = await import("../src/owner.js");

function repo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], { cwd: dir });
  return fs.realpathSync(dir);
}
function task(id, meta, questions = {}) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(path.join(dir, "questions"), { recursive: true });
  fs.mkdirSync(path.join(dir, "answers"), { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", files: [],
    created: "2026-12-09T10:00:00.000Z", session: `ses_${id}`, ...meta }));
  for (const [qid, q] of Object.entries(questions)) {
    fs.writeFileSync(path.join(dir, "questions", `${qid}.json`), JSON.stringify({ options: ["a", "b"], my_default: "a", t: C.now(), ...q }));
  }
}
const q = (id, qid) => JSON.parse(fs.readFileSync(path.join(home, "tasks", id, "questions", `${qid}.json`), "utf8"));
const logLines = () => fs.readFileSync(C.LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const inboxEvents = () => fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(C.INBOX, f), "utf8")));

function snap(...args) {
  const r = spawnSync(process.execPath, [path.join(SRC, "snapshot.js"), ...args], { env, encoding: "utf8" });
  return { code: r.status, out: JSON.parse(r.stdout) };
}

const a = repo("a");
const b = repo("b");
task("tu", { project: a, state: "running", cwd: a }, { q1: { question: "Which name for the app?" }, q2: { question: "Tabs or spaces?" } });
task("tn", { project: a, state: "running", cwd: a });
task("tdone", { project: a, state: "done", cwd: a });
task("tother", { project: b, state: "running", cwd: b }, { qb: { question: "b?" } });

let planner, builder;
const connect = async (role) => {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(SRC, "server.js"), role], cwd: a, stderr: "ignore", env }));
  return c;
};
before(async () => { planner = await connect("planner"); builder = await connect("builder"); });
after(async () => { await planner?.close(); await builder?.close(); fs.rmSync(base, { recursive: true, force: true }); });
const call = async (client, name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
};

test("own and disown: the newest claim wins, only the holder can drop it", () => {
  let r = snap("own", path.join(a), "ses_1");
  assert.equal(r.code, 0);
  assert.equal(r.out.ok, true);
  assert.equal(r.out.project, a);
  assert.equal(r.out.owner.session, "ses_1");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(O.ownerFile(a), "utf8"))).sort(), ["at", "session"]);

  r = snap("own", a, "ses_2");
  assert.equal(O.readOwner(a).session, "ses_2");

  r = snap("disown", a, "ses_1");
  assert.equal(r.out.ok, true);
  assert.equal(r.out.dropped, false);
  assert.equal(O.readOwner(a).session, "ses_2");

  r = snap("disown", a, "ses_2");
  assert.equal(r.out.dropped, true);
  assert.equal(O.readOwner(a), null);

  fs.mkdirSync(path.join(base, "not-a-repo"));
  r = snap("own", path.join(base, "not-a-repo"), "ses_1");
  assert.equal(r.code, 0);
  assert.equal(r.out.ok, false);
  assert.match(r.out.error, /is not a git repository/);

  r = snap("own", a);
  assert.equal(r.code, 1, "missing argument");
  assert.equal(r.out.ok, false);
});

test("ask_user refuses without a fresh owner and tells Opus to ask itself", async () => {
  let r = await call(planner, "ask_user", { task_id: "tu", question_id: "q1", context: "The name shows on the home screen." });
  assert.equal(r.isError, true);
  assert.match(r.text, /question dialog/);
  assert.match(r.text, /answer\(task_id="tu", question_id="q1"/);
  assert.equal(q("tu", "q1").forUser, undefined);

  // A stale owner (3 minutes old) counts as no owner.
  fs.mkdirSync(O.OWNERS, { recursive: true });
  C.writeJSON(O.ownerFile(a), { session: "ses_old", at: new Date(Date.now() - 3 * 60_000).toISOString() });
  r = await call(planner, "ask_user", { task_id: "tu", question_id: "q1", context: "x" });
  assert.equal(r.isError, true);
  assert.equal(q("tu", "q1").forUser, undefined);
});

test("ask_user marks the question for the user while a session owns the project", async () => {
  O.claim(a, "ses_owner");
  const r = await call(planner, "ask_user", { task_id: "tu", question_id: "q1", context: "The name shows on the home screen.", choices: ["Ballast", "Keel"] });
  assert.equal(r.isError, false, r.text);
  const saved = q("tu", "q1");
  assert.equal(saved.forUser, true);
  assert.equal(saved.context, "The name shows on the home screen.");
  assert.deepEqual(saved.choices, ["Ballast", "Keel"]);
  assert.equal(saved.question, "Which name for the app?", "the builder's question is kept");
  assert.ok(logLines().some((l) => l.kind === "ask_user" && l.to === "tu" && l.qid === "q1"));

  // Without choices, no choices field.
  const r2 = await call(planner, "ask_user", { task_id: "tu", question_id: "q2", context: "Style." });
  assert.equal(r2.isError, false);
  assert.equal("choices" in q("tu", "q2"), false);
});

test("ask_user refuses unknown, answered and other-project questions", async () => {
  O.claim(a, "ses_owner");
  let r = await call(planner, "ask_user", { task_id: "tu", question_id: "qnope", context: "x" });
  assert.equal(r.isError, true);
  assert.match(r.text, /No question qnope/);
  r = await call(planner, "ask_user", { task_id: "tother", question_id: "qb", context: "x" });
  assert.equal(r.isError, true);
  assert.match(r.text, /belongs to project/);
  assert.equal(q("tother", "qb").forUser, undefined);
});

test("answer as the user: logged, no second wake for Opus, and the builder gets it like any answer", async () => {
  // A pending inbox question for q1: answering it makes the event stale.
  C.inbox("tu", "question", { qid: "q1", question: "Which name for the app?" });
  const r = snap("answer", "tu", "q1", "Ballast");
  assert.equal(r.code, 0);
  assert.equal(r.out.ok, true, JSON.stringify(r.out));
  const ans = JSON.parse(fs.readFileSync(path.join(home, "tasks", "tu", "answers", "q1.json"), "utf8"));
  assert.equal(ans.text, "Ballast");
  assert.equal(ans.by, "USER");
  assert.ok(logLines().some((l) => l.from === "USER" && l.to === "tu" && l.kind === "answer" && l.text === "Ballast" && l.qid === "q1"));
  // The plugin sends Opus its own [foreman] line, so no user_action event.
  assert.ok(!inboxEvents().some((e) => e.task === "tu" && e.kind === "user_action" && /USER answered q1/.test(e.text)));
  assert.ok(!inboxEvents().some((e) => e.task === "tu" && e.kind === "question" && e.qid === "q1"), "the stale question event is gone");

  const got = await call(builder, "wait_answer", { task_id: "tu", question_id: "q1" });
  assert.match(got.text, /^ARCHITECT ANSWER: Ballast/);

  // A second answer is refused, exit code still 0.
  const again = snap("answer", "tu", "q1", "Keel");
  assert.equal(again.code, 0);
  assert.equal(again.out.ok, false);
  assert.match(again.out.error, /already answered/);
  const none = snap("answer", "tu", "qnope", "x");
  assert.equal(none.out.ok, false);
  assert.equal(snap("answer", "tu", "q2").code, 1, "missing text");
});

test("note as the user goes to a running builder; a finished one saves it for reply", () => {
  const r = snap("note", "tn", "Use the blue logo");
  assert.equal(r.code, 0);
  assert.equal(r.out.ok, true, JSON.stringify(r.out));
  assert.ok(logLines().some((l) => l.from === "USER" && l.to === "tn" && l.kind === "note" && l.text === "Use the blue logo"));
  assert.ok(inboxEvents().some((e) => e.task === "tn" && e.kind === "user_action" && /USER sent a note: Use the blue logo/.test(e.text)));

  const done = snap("note", "tdone", "too late");
  assert.equal(done.code, 0);
  assert.equal(done.out.ok, true, JSON.stringify(done.out));
  assert.match(done.out.msg, /tdone finished before the note arrived \(state done\)\. The note is saved/);
  assert.ok(C.peekNotes("tdone").some((x) => x.text === "too late"), "the note is queued for the next reply");
  assert.equal(snap("note", "nosuch", "x").out.ok, false);
  assert.equal(snap("note", "tn").code, 1, "missing text");
});

test("stop prints ok:false for an unknown task, exit code 0", () => {
  const r = snap("stop", "nosuch");
  assert.equal(r.code, 0);
  assert.equal(r.out.ok, false);
});

test("stop goes through ops.stop: ok:false for a task that is not running", () => {
  const r = snap("stop", "tdone");
  assert.equal(r.code, 0);
  assert.equal(r.out.ok, false);
  assert.equal(r.out.error, "tdone is done, not running");
});

test("stop of a visual review goes through ops.stop and cancels the review", () => {
  task("trev", { project: a, state: "reviewing", cwd: a, mode: "build", visual_review: true,
    review: { status: "critic", round: 1, attempt: 1, activeCritic: null, critics: [], history: [], shots: [] } });
  const r = snap("stop", "trev");
  assert.equal(r.out.ok, true, JSON.stringify(r.out));
  assert.match(r.out.msg, /Stopped the visual review of trev/);
  const m = C.meta("trev");
  assert.equal(m.state, "stopped");
  assert.equal(m.review.status, "cancelled");
});

test("board and detail survive a corrupt question file, a missing created and a missing spec", () => {
  task("tbad", { project: a, state: "done", cwd: a }, { qa: { question: "fine?", t: "2026-12-09T10:00:00.000Z" }, qnot: { question: "no time" } });
  fs.writeFileSync(path.join(home, "tasks", "tbad", "questions", "qbroken.json"), "{ not json");
  // A question with no t at all.
  fs.writeFileSync(path.join(home, "tasks", "tbad", "questions", "qnot.json"), JSON.stringify({ question: "no time" }));
  task("tnocreated", { project: a, state: "done", cwd: a, created: undefined });
  const board = spawnSync(process.execPath, [path.join(SRC, "snapshot.js"), "board", a], { env, encoding: "utf8" });
  assert.equal(board.status, 0, board.stderr);
  const out = JSON.parse(board.stdout);
  assert.ok(out.tasks.some((t) => t.id === "tbad" && t.questions === 2), "the broken question is skipped");
  assert.ok(out.tasks.some((t) => t.id === "tnocreated"));

  const detail = spawnSync(process.execPath, [path.join(SRC, "snapshot.js"), "detail", "tbad"], { env, encoding: "utf8" });
  assert.equal(detail.status, 0, detail.stderr);
  const d = JSON.parse(detail.stdout);
  assert.equal(d.spec, "", "no spec.md is an empty spec, not a crash");
  assert.equal(d.questions.length, 2);
});

test("diff: a merged task shows its merge commit; a task with no branch says why", () => {
  // A merge commit on a fresh repo: the branch adds b.txt, then merges with --no-ff.
  const r = repo("merged");
  execFileSync("git", ["checkout", "-q", "-b", "foreman/tm"], { cwd: r });
  fs.writeFileSync(path.join(r, "b.txt"), "from the task\n");
  execFileSync("git", ["add", "-A"], { cwd: r });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "task"], { cwd: r });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: r });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: r, encoding: "utf8" }).trim();
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-ff", "-q", "-m", "merge", "foreman/tm"], { cwd: r });
  const mergeCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: r, encoding: "utf8" }).trim();
  execFileSync("git", ["branch", "-D", "foreman/tm"], { cwd: r });
  // Later work on main must not show up in the merged task's diff.
  fs.writeFileSync(path.join(r, "c.txt"), "later work\n");
  execFileSync("git", ["add", "-A"], { cwd: r });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "later"], { cwd: r });
  task("tmerged", { project: r, state: "merged", cwd: path.join(r, ".foreman", "wt", "tmerged"), branch: "foreman/tm", base, mergeCommit });
  fs.writeFileSync(path.join(home, "tasks", "tmerged", "spec.md"), "spec\n");

  const d = snap("diff", "tmerged").out;
  assert.match(d.diff, /b\.txt/);
  assert.doesNotMatch(d.diff, /c\.txt/);
  assert.match(snap("detail", "tmerged").out.diffstat, /b\.txt/);

  task("tnobranch", { project: a, state: "failed", cwd: a, branch: null });
  const nb = snap("diff", "tnobranch").out;
  assert.equal(nb.diff, "");
  assert.match(nb.note, /not started yet/);
  task("tscout", { project: a, state: "done", cwd: a, mode: "scout", branch: null });
  assert.match(snap("diff", "tscout").out.note, /scout tasks have no diff/);
});
