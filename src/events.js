// Text for foreman events, as the planner sees it. wait_any (src/server.js) and
// the plugin's event stream (src/watch.js) both use these, so Opus gets the
// same words from either path.
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";
import * as RV from "./review.js";
import * as O from "./owner.js";
import * as S from "./sessions.js";

// An artifact path as the planner should open it: absolute in the task's
// worktree, or as given when the task has no worktree path.
const artifactPath = (m, a) => (m.cwd ? path.resolve(m.cwd, String(a)) : String(a));

export function fmtEvent(e) {
  const m = C.meta(e.task) || {};
  if (e.kind === "user_action") return `USER ACTION on ${e.task} (${m.title}): ${e.text}`;
  if (e.kind === "question") return `QUESTION from ${e.task} (${m.title}) — question_id ${e.qid}\n${e.question}\nOptions: ${(e.options || []).join(" | ") || "-"}\nBuilder's default: ${e.my_default}\n→ answer(task_id="${e.task}", question_id="${e.qid}", text=...)`;
  if (e.kind === "done") return `DONE ${e.task} (${m.title})\nSummary: ${e.summary}\nRisks: ${e.risks || "-"}\nDefaults taken without your answer: ${(e.defaults || []).join("; ") || "none"}${m.branch ? `\nWorktree: ${m.cwd}` : ""}${e.artifacts?.length ? `\nArtifacts: ${e.artifacts.map((a) => artifactPath(m, a)).join(", ")}` : ""}\n→ call result("${e.task}") to review.`;
  return `${String(e.kind || "event").toUpperCase()} ${e.task} (${m.title}): ${e.text}`;
}

// A question the planner passed to the user (ask_user): shown for context,
// with no answer() call, so Opus does not answer it.
function fmtUserQuestion(q) {
  const m = C.meta(q.task) || {};
  return `QUESTION from ${q.task} (${m.title}) — question_id ${q.qid}\n${q.question}\nOptions: ${(q.choices || q.options || []).join(" | ") || "-"}`;
}

// "reviewing (round N/3)" for a task in the visual review loop.
export function reviewingLabel(t) { return `reviewing (round ${t.review?.round || 1}/${RV.MAX_ROUNDS})`; }

// ── inbox claims ──
// Two readers can see the same inbox file: a planner's wait_any and the
// plugin's watcher, or a cancelled wait_any loop and its retry. A reader first
// renames each file to <file>.<pid>.claim; only the reader whose rename worked
// owns the event. It deletes the claims once the text is built, or renames
// them back when it gives up, so an event is never lost or sent twice.
export const CLAIM_STALE_MS = 5 * 60_000;

// Claim inbox files (absolute paths). Returns [{ file, claim, e }] for the
// files this process won; e is the parsed event, or null when unreadable.
export function claimEvents(files) {
  const out = [];
  for (const file of files) {
    const claim = `${file}.${process.pid}.claim`;
    try { fs.renameSync(file, claim); } catch { continue; }
    // A rename keeps the old mtime; stamp the claim so it is not taken for stale.
    try { const t = new Date(); fs.utimesSync(claim, t, t); } catch {}
    out.push({ file, claim, e: C.readJSON(claim, null) });
  }
  return out;
}

// Give claimed events back to the inbox.
export function releaseClaims(claims) {
  for (const c of claims) { try { fs.renameSync(c.claim, c.file); } catch {} }
}

// The events were delivered: delete their claims.
export function dropClaims(claims) {
  for (const c of claims) { try { fs.rmSync(c.claim, { force: true }); } catch {} }
}

// Claims older than CLAIM_STALE_MS belong to a reader that died: put them
// back in the inbox. Run when a reader starts. Returns the files restored.
export function recoverStaleClaims(dir = C.INBOX, at = Date.now()) {
  const back = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".claim")); } catch { return back; }
  for (const f of files) {
    const claim = path.join(dir, f);
    const orig = f.replace(/\.\d+\.claim$/, "");
    if (orig === f || !orig.endsWith(".json")) continue;
    try {
      if (at - fs.statSync(claim).mtimeMs <= CLAIM_STALE_MS) continue;
      fs.renameSync(claim, path.join(dir, orig));
      back.push(orig);
    } catch {}
  }
  return back;
}

// ── who takes an event ──
// An event whose planner session ended would sit in the inbox forever. Once
// that session is gone (sessions.js plannerAlive: no live MCP server and no
// plugin of it owns the project) and the event is this old, another planner of
// the same project may take it. The age only debounces; liveness decides.
export const ORPHAN_MS = 60_000;

const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// When the event was written: its t field, else the timestamp in its id or
// file name ("<ms>-<hex>.json"). NaN when unknown.
export function eventTime(e, file = "") {
  const t = Date.parse(e?.t);
  if (Number.isFinite(t)) return t;
  const m = /^(\d{12,})-/.exec(String(e?.id || "")) || /^(\d{12,})-/.exec(path.basename(String(file)));
  return m ? Number(m[1]) : NaN;
}

// May `session` take event e of task m?
// - The task records this session as its planner: yes.
// - The task records no planner session: the caller's own rule decides
//   (isOwner: the watcher owns this project and the task is this project's;
//   wait_any: its own-project rule).
// - The task records another session: only when that session has ended (no
//   live MCP server of it, and no plugin of it owns the project), the event is
//   older than ORPHAN_MS, and the caller plans the same project (root): the
//   fresh owner, or with anyPlanner (wait_any) any planner of it. A busy but
//   live session keeps its events however old they are.
// `session` may be a list of ids (one Claude Code process across /clear).
export function mayTake(e, m, session, { isOwner = false, root = null, anyPlanner = false, file = "", at = Date.now() } = {}) {
  const match = C.eventSessionMatch(m, session);
  if (match === true) return true;
  if (match === null) return Boolean(isOwner);
  if (!root || !m?.project || realPath(m.project) !== realPath(root)) return false;
  const t = eventTime(e, file);
  if (!Number.isFinite(t) || at - t < ORPHAN_MS) return false;
  if (S.plannerAlive(m.plannerSession, m.project, at)) return false;
  if (anyPlanner) return true;
  const owner = O.readOwner(m.project);
  const ids = (Array.isArray(session) ? session : [session]).filter(Boolean);
  return Boolean(owner) && O.ownerFresh(m.project, at) && ids.some((s) => O.ownerCovers(owner, s));
}

const runningTasks = () => C.allTasks().filter((t) => t.state === "running");

// Questions with no answer yet, across the tasks that are running, oldest first.
// A question file tasks/<id>/questions/<qid>.json with no matching
// tasks/<id>/answers/<qid>.json is still waiting for the planner. A question
// the builder gave up on has an auto answer file, so it is not open. Questions
// from an earlier run (asked before m.runStarted) are left out: that builder
// no longer waits. forUser marks a question passed to the user with ask_user.
export function openQuestions(tasks = runningTasks()) {
  const out = [];
  for (const m of tasks) {
    const qd = path.join(C.taskDir(m.id), "questions");
    let files = [];
    try { files = fs.readdirSync(qd).filter((f) => f.endsWith(".json")); } catch { continue; }
    const since = Date.parse(m.runStarted);
    for (const f of files) {
      if (fs.existsSync(path.join(C.taskDir(m.id), "answers", f))) continue;
      const q = C.readJSON(path.join(qd, f), null);
      if (!q || typeof q !== "object") continue;
      const asked = Date.parse(q.t);
      if (Number.isFinite(since) && Number.isFinite(asked) && asked < since) continue;
      out.push({ kind: "question", task: m.id, qid: f.replace(/\.json$/, ""),
        question: q.question || "", options: Array.isArray(q.options) ? q.options : [], my_default: q.my_default || "", t: q.t || "",
        forUser: q.forUser === true, ...(Array.isArray(q.choices) ? { choices: q.choices } : {}) });
    }
  }
  return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

// The OPEN QUESTIONS block for a wait_any result, or "". Questions already in the
// same result as inbox events are not listed twice. Questions passed to the
// user come in their own block, without an answer() call.
export function openQuestionsText(events = [], open = openQuestions()) {
  const shown = new Set(events.filter((e) => e.kind === "question").map((e) => `${e.task}/${e.qid}`));
  const rest = open.filter((q) => !shown.has(`${q.task}/${q.qid}`));
  const mine = rest.filter((q) => !q.forUser);
  const user = rest.filter((q) => q.forUser);
  const blocks = [];
  if (mine.length) blocks.push(`OPEN QUESTIONS (not answered yet):\n\n${mine.map(fmtEvent).join("\n\n---\n\n")}`);
  if (user.length) blocks.push(`WAITING FOR THE USER (do not answer):\n\n${user.map(fmtUserQuestion).join("\n\n---\n\n")}`);
  return blocks.join("\n\n");
}

// The whole text wait_any returns for a set of inbox events: the events, then
// any other open questions.
export function eventsText(events, open = []) {
  const text = events.map(fmtEvent).join("\n\n---\n\n");
  const block = openQuestionsText(events, open);
  return block ? `${text}\n\n${block}` : text;
}

// wait_any's timeout line: a builder sitting on an unanswered question says so
// instead of showing stale progress text.
export function waitingLine(running, open = []) {
  const newest = new Map();
  for (const q of open) newest.set(q.task, q); // oldest first, so the newest wins
  const parts = running.map((t) => {
    const q = newest.get(t.id);
    const what = q ? (q.forUser ? `waiting for the user's answer to ${q.qid}` : `waiting for your answer to ${q.qid}`)
      : t.state === "queued" ? "queued: " + t.waiting : t.state === "reviewing" ? reviewingLabel(t) : t.progress || "no progress note";
    return `${t.id} (${t.title}, ${what})`;
  });
  return `No events yet. Still running: ${parts.join("; ")}. Call wait_any again.`;
}
