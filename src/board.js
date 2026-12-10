// The board the Claude Code plugin shows: plan, build tasks and totals for one
// project. src/watch.js prints it as {"type":"board",...}; the shape is the
// contract in docs/plugin-design.md ("Interfaces").
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";
import * as RV from "./review.js";
import * as O from "./owner.js";

export const UI_STATES = ["asking", "building", "review", "merged", "queued", "failed"];

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// The oldest question with no answer file, in the board's shape, or null.
// `m` is the task's meta (or its id). Only questions of the current run count,
// as in core.openQuestion and events.openQuestions: a question asked before
// m.runStarted belongs to a builder that no longer waits for the answer.
export function openQuestionOf(m) {
  const meta = typeof m === "string" ? C.meta(m) || { id: m } : m;
  const id = meta.id;
  const qd = path.join(C.taskDir(id), "questions");
  let files = [];
  try { files = fs.readdirSync(qd).filter((f) => f.endsWith(".json")); } catch { return null; }
  const since = Date.parse(meta.runStarted || "");
  const current = (q) => { const asked = Date.parse(q.t || ""); return !(Number.isFinite(since) && Number.isFinite(asked) && asked < since); };
  const open = files
    .filter((f) => !fs.existsSync(path.join(C.taskDir(id), "answers", f)))
    .map((f) => ({ qid: f.replace(/\.json$/, ""), q: C.readJSON(path.join(qd, f), null) }))
    .filter((x) => x.q && typeof x.q === "object" && current(x.q))
    .sort((a, b) => String(a.q.t || "").localeCompare(String(b.q.t || "")));
  if (!open.length) return null;
  const { qid, q } = open[0];
  const out = { qid, question: String(q.question || ""), options: Array.isArray(q.options) ? q.options : [],
    my_default: String(q.my_default || ""), forUser: q.forUser === true, context: q.context ?? null };
  if (Array.isArray(q.choices)) out.choices = q.choices;
  return out;
}

// A running builder is stalled when foreman reported a stall (meta.stallReported)
// and no new step came after it. Any new step clears it. Same rule as the old
// dashboard snapshot.
export function isStalled(m, ev) {
  if (m.state !== "running" || !m.stallReported) return false;
  return !ev.lastAt || Date.parse(ev.lastAt) <= Date.parse(m.stallReported);
}

// Contract mapping. An open question counts only while the builder runs (a
// stopped builder cannot read the answer). A stalled running builder shows as
// failed, so the user sees it needs attention.
export function uiState(m, { asking = false, stalled = false } = {}) {
  if (m.state === "running" && asking) return "asking";
  if (m.state === "running" && stalled) return "failed";
  if (["running", "starting"].includes(m.state)) return "building";
  if (["done", "reviewing"].includes(m.state)) return "review";
  if (m.state === "merged") return "merged";
  if (m.state === "queued") return "queued";
  return "failed"; // stopped, failed, anything unknown
}

const ACTIVE = ["running", "starting", "reviewing", "queued"];

// When the build ended: null while it is active, else the done report's time,
// else the last builder step, else when meta.json last changed.
function endedAt(m, ev) {
  if (ACTIVE.includes(m.state)) return null;
  const done = C.readJSON(path.join(C.taskDir(m.id), "done.json"), null);
  if (done?.t) return done.t;
  if (ev.lastAt) return ev.lastAt;
  try { return fs.statSync(path.join(C.taskDir(m.id), "meta.json")).mtime.toISOString(); } catch { return null; }
}

// Builder dollars, critic runs included: the cost each run reported, or for a
// $0 run (a subscription route) the API-price estimate for that run's own
// route (a critic can run on another route than its builder task).
export function costOf(m, ev = C.events(m.id)) {
  const c = C.runsCost([{ route: C.taskRoute(m), cost: ev.cost, tokens: ev.tokens }, ...RV.criticRuns(m)]);
  return c.cost + c.api;
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function taskCard(m, at = Date.now()) {
  const ev = C.events(m.id);
  const openQuestion = m.state === "running" ? openQuestionOf(m) : null;
  const stalled = isStalled(m, ev);
  const startedAt = m.started || m.runStarted || null;
  const ended = endedAt(m, ev);
  const start = Date.parse(startedAt);
  const end = ended ? Date.parse(ended) : at;
  // Whole minutes, so the board does not change every tick.
  const minutes = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.floor((end - start) / 60000)) : 0;
  return {
    id: m.id, title: m.title || "", state: m.state, kind: m.kind || "other", mode: m.mode,
    plan_step: m.plan_step ?? null, depends_on: m.depends_on || [],
    startedAt, endedAt: ended, minutes, cost: round6(costOf(m, ev)),
    progress: m.progress || "", lastStep: ev.lines[ev.lines.length - 1] || "",
    ui: uiState(m, { asking: Boolean(openQuestion), stalled }),
    openQuestion, stalled,
    mergeCommit: m.mergeCommit ? String(m.mergeCommit).slice(0, 7) : null,
  };
}

function planOf(project) {
  const p = C.readPlan(project);
  if (!p || !Array.isArray(p.steps)) return null;
  return { goal: p.goal || "", steps: p.steps.map((s) => ({ id: s.id, title: s.title, status: s.status, ...(s.note ? { note: s.note } : {}) })) };
}

// The board for `project` (an absolute repo root). Build tasks of this project
// only, oldest first; scouts and discarded tasks are left out.
export function buildBoard(project, at = Date.now()) {
  const root = real(project);
  const rows = [];
  for (const m of C.allTasks()) {
    try {
      if (m.mode !== "build" || !m.project || real(m.project) !== root || m.state === "discarded") continue;
      rows.push({ created: String(m.created || ""), card: taskCard(m, at) });
    } catch { /* one bad task must not break the board */ }
  }
  const tasks = rows.sort((a, b) => a.created.localeCompare(b.created)).map((r) => r.card);
  const totals = Object.fromEntries(UI_STATES.map((s) => [s, 0]));
  totals.cost = 0;
  for (const t of tasks) { totals[t.ui] += 1; totals.cost += t.cost; }
  totals.cost = round6(totals.cost);
  return { type: "board", project, projectName: path.basename(project), plan: planOf(project), tasks, totals, owner: O.readOwner(project) };
}
