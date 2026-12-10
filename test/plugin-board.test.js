// The plugin board (src/board.js) and the shared event text (src/events.js).
// Task folders are written by hand; no builder runs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-board-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";

const C = await import("../src/core.js");
const O = await import("../src/owner.js");
const { buildBoard, uiState } = await import("../src/board.js");
const E = await import("../src/events.js");
const server = await import("../src/server.js");

const project = path.join(base, "Ballast");
const other = path.join(base, "other");
fs.mkdirSync(project); fs.mkdirSync(other);

let n = 0;
function task(id, meta, files = {}) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", project,
    created: `2026-12-09T10:00:${String(n++).padStart(2, "0")}.000Z`, ...meta }));
  for (const [f, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  }
}
const step = (o) => JSON.stringify(o) + "\n";
const tokens = { input: 100_000, output: 20_000, reasoning: 10_000, cache: { read: 1_000_000, write: 0 } };

task("tq", { state: "running", started: "2026-12-09T10:00:00.000Z" }, {
  "questions/q1.json": { question: "Dark or light first?", options: ["dark", "light"], my_default: "dark", t: "2026-12-09T10:01:00.000Z",
    forUser: true, context: "The first screen the user sees.", choices: ["Dark", "Light"] },
  "events.jsonl": step({ type: "step_finish", timestamp: Date.parse("2026-12-09T10:02:00Z"), part: { cost: 0, tokens } })
    + step({ type: "text", timestamp: Date.parse("2026-12-09T10:03:00Z"), part: { text: "asking about the theme" } }),
});
task("tr", { state: "running", progress: "writing tests" }, {
  "questions/q2.json": { question: "old one", options: [], my_default: "x", t: "2026-12-09T10:00:00.000Z" },
  "answers/q2.json": { text: "y", by: "OPUS", t: "2026-12-09T10:00:30.000Z" },
});
task("tstart", { state: "starting" });
task("tstall", { state: "running", stallReported: "2026-12-09T10:10:00.000Z" }, {
  "events.jsonl": step({ type: "text", timestamp: Date.parse("2026-12-09T10:05:00Z"), part: { text: "last words" } }),
});
task("tdone", { state: "done", started: "2026-12-09T10:00:00.000Z" }, {
  "done.json": { summary: "ok", t: "2026-12-09T10:12:30.000Z" },
  "questions/q3.json": { question: "never answered", options: [], my_default: "z", t: "2026-12-09T10:01:00.000Z" },
});
task("trev", { state: "reviewing" });
task("tmerged", { state: "merged", mergeCommit: "abc1234def5678" });
task("tqueued", { state: "queued", waiting: "waiting for tdone" });
task("tstopped", { state: "stopped" });
task("tfailed", { state: "failed" });
// Left out: a scout, a discarded task, another project's task.
task("tscout", { state: "running", mode: "scout" });
task("tdisc", { state: "discarded" });
task("tother", { state: "running", project: other });

fs.mkdirSync(path.join(home, "plans"), { recursive: true });
C.writePlan(project, { goal: "Ship it", steps: [{ id: "s1", title: "Theme", status: "doing", note: "dark first" }, { id: "s2", title: "Menu", status: "todo" }] });
O.claim(project, "ses_owner");

const board = buildBoard(project, Date.parse("2026-12-09T10:20:00Z"));
const byId = Object.fromEntries(board.tasks.map((t) => [t.id, t]));

test("board has the contract's top-level fields", () => {
  assert.equal(board.type, "board");
  assert.equal(board.project, project);
  assert.equal(board.projectName, "Ballast");
  assert.deepEqual(board.plan, { goal: "Ship it", steps: [{ id: "s1", title: "Theme", status: "doing", note: "dark first" }, { id: "s2", title: "Menu", status: "todo" }] });
  assert.equal(board.owner.session, "ses_owner");
  assert.match(board.owner.at, /^\d{4}-/);
});

test("board lists only this project's build tasks, oldest first", () => {
  assert.deepEqual(board.tasks.map((t) => t.id), ["tq", "tr", "tstart", "tstall", "tdone", "trev", "tmerged", "tqueued", "tstopped", "tfailed"]);
});

test("ui maps every state as the contract says", () => {
  const ui = Object.fromEntries(board.tasks.map((t) => [t.id, t.ui]));
  assert.deepEqual(ui, { tq: "asking", tr: "building", tstart: "building", tstall: "failed", tdone: "review", trev: "review",
    tmerged: "merged", tqueued: "queued", tstopped: "failed", tfailed: "failed" });
  assert.equal(uiState({ state: "running" }, { asking: true, stalled: true }), "asking");
});

test("openQuestion carries forUser, context and choices", () => {
  assert.deepEqual(byId.tq.openQuestion, { qid: "q1", question: "Dark or light first?", options: ["dark", "light"], my_default: "dark",
    forUser: true, context: "The first screen the user sees.", choices: ["Dark", "Light"] });
  assert.equal(byId.tr.openQuestion, null, "answered questions are not open");
  assert.equal(byId.tdone.openQuestion, null, "only a running builder can be asking");
});

test("stalled, cost, lastStep, minutes and mergeCommit", () => {
  assert.equal(byId.tstall.stalled, true);
  assert.equal(byId.tq.stalled, false);
  assert.equal(byId.tq.cost, Math.round(C.apiCost({ input: 100_000, output: 20_000, reasoning: 10_000, cacheRead: 1_000_000 }) * 1e6) / 1e6);
  assert.equal(byId.tq.lastStep, "text: asking about the theme");
  assert.equal(byId.tq.minutes, 20, "running: started to now");
  assert.equal(byId.tq.endedAt, null);
  assert.equal(byId.tdone.endedAt, "2026-12-09T10:12:30.000Z");
  assert.equal(byId.tdone.minutes, 12, "finished: started to the done report");
  assert.equal(byId.tmerged.mergeCommit, "abc1234");
  assert.equal(byId.tr.mergeCommit, null);
  assert.equal(byId.tr.progress, "writing tests");
  assert.equal(byId.tr.kind, "other");
});

test("a card shows the reported cost when the runs reported one, else the API estimate for its route", () => {
  const paid = path.join(base, "paid");
  fs.mkdirSync(paid);
  const reported = step({ type: "step_finish", timestamp: Date.parse("2026-12-09T10:02:00Z"), part: { cost: 0.05, tokens } });
  task("tpaid", { state: "done", project: paid, route: "deepseek" }, { "events.jsonl": reported });
  task("tfree", { state: "done", project: paid, route: "go" }, {
    "events.jsonl": step({ type: "step_finish", timestamp: Date.parse("2026-12-09T10:02:00Z"), part: { cost: 0, tokens } }) });
  const cards = Object.fromEntries(buildBoard(paid).tasks.map((t) => [t.id, t]));
  assert.equal(cards.tpaid.cost, 0.05, "the reported dollars, not a DeepSeek estimate");
  const free = { input: 100_000, output: 20_000, reasoning: 10_000, cacheRead: 1_000_000 };
  assert.equal(cards.tfree.cost, Math.round(C.apiCost(free, "go") * 1e6) / 1e6);
});

test("totals count each ui state and sum the cost", () => {
  assert.deepEqual({ ...board.totals, cost: undefined }, { asking: 1, building: 2, review: 2, merged: 1, queued: 1, failed: 3, cost: undefined });
  assert.equal(board.totals.cost, byId.tq.cost);
});

test("a corrupt question file does not break the board", () => {
  fs.writeFileSync(path.join(home, "tasks", "tr", "questions", "qbad.json"), "{not json");
  const b = buildBoard(project);
  assert.equal(b.tasks.find((t) => t.id === "tr").ui, "building");
});

test("wait_any text is unchanged after the move to events.js", () => {
  // server.js re-exports the very same helpers.
  assert.equal(server.openQuestions, E.openQuestions);
  assert.equal(server.openQuestionsText, E.openQuestionsText);
  assert.equal(server.waitingLine, E.waitingLine);
  const evs = [
    { kind: "question", task: "tq", qid: "q9", question: "Which font?", options: ["A", "B"], my_default: "A" },
    { kind: "done", task: "tdone", summary: "added it", risks: "", defaults: [] },
    { kind: "stalled", task: "tstall", text: "No new step for 6 min." },
    { kind: "user_action", task: "tr", text: "USER answered q2: y" },
  ];
  const open = E.openQuestions(C.allTasks().filter((t) => t.id === "tq"));
  assert.equal(E.eventsText(evs, open), [
    'QUESTION from tq (task tq) — question_id q9\nWhich font?\nOptions: A | B\nBuilder\'s default: A\n→ answer(task_id="tq", question_id="q9", text=...)',
    'DONE tdone (task tdone)\nSummary: added it\nRisks: -\nDefaults taken without your answer: none\n→ call result("tdone") to review.',
    "STALLED tstall (task tstall): No new step for 6 min.",
    "USER ACTION on tr (task tr): USER answered q2: y",
  ].join("\n\n---\n\n") + '\n\nWAITING FOR THE USER (do not answer):\n\nQUESTION from tq (task tq) — question_id q1\nDark or light first?\nOptions: Dark | Light');
});

test("a question passed to the user has no answer() call; Opus's own questions keep theirs", () => {
  const open = [
    { kind: "question", task: "tq", qid: "q1", question: "Dark or light first?", options: ["dark", "light"], my_default: "dark", forUser: true, choices: ["Dark", "Light"] },
    { kind: "question", task: "tr", qid: "q7", question: "Which port?", options: ["80", "8080"], my_default: "8080", forUser: false },
  ];
  const text = E.openQuestionsText([], open);
  const [mine, user] = text.split("WAITING FOR THE USER (do not answer):");
  assert.match(mine, /^OPEN QUESTIONS \(not answered yet\):[\s\S]*answer\(task_id="tr", question_id="q7"/);
  assert.doesNotMatch(mine, /q1/);
  assert.match(user, /question_id q1\nDark or light first\?/);
  assert.doesNotMatch(user, /answer\(/);
  assert.match(E.waitingLine([{ id: "tq", title: "task tq", state: "running" }], [open[0]]), /waiting for the user's answer to q1/);
});

test("openQuestions keeps forUser, skips questions from an earlier run and auto-answered ones", () => {
  task("tlater", { state: "running", runStarted: "2026-12-09T11:00:00.000Z" }, {
    "questions/qold.json": { question: "from the last run", options: [], my_default: "a", t: "2026-12-09T10:30:00.000Z" },
    "questions/qnew.json": { question: "this run", options: [], my_default: "b", t: "2026-12-09T11:05:00.000Z", forUser: true },
    "questions/qauto.json": { question: "gave up", options: [], my_default: "c", t: "2026-12-09T11:01:00.000Z" },
    "answers/qauto.json": { text: "no answer in 20 min: default used", by: "FOREMAN", auto: true, t: "2026-12-09T11:21:00.000Z" },
  });
  const open = E.openQuestions([C.meta("tlater")]);
  assert.deepEqual(open.map((q) => [q.qid, q.forUser]), [["qnew", true]]);
});

test("fmtEvent survives an event with no kind and a done task with no worktree path", () => {
  task("tnocwd", { state: "done" });
  assert.match(E.fmtEvent({ task: "tnocwd", text: "hello" }), /^EVENT tnocwd \(task tnocwd\): hello$/);
  const done = E.fmtEvent({ kind: "done", task: "tnocwd", summary: "s", artifacts: ["shots/a.png"] });
  assert.match(done, /Artifacts: shots\/a\.png/);
});
