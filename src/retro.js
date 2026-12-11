// Planner retrospectives. When a project's foreman work is complete (a plan
// whose steps are all done or dropped, and no builder task still open), the
// planner is asked once to write a short review: how the builders behaved, what
// friction foreman caused, and an estimate of an all-Opus run. The reviews are
// collected in ~/.foreman/reviews/ as markdown, one file each.
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";
import { buildBoard } from "./board.js";

export const REVIEWS = path.join(C.HOME, "reviews");
const OPEN = new Set(["queued", "starting", "running", "reviewing", "done"]);

// When this plan started, as a time; NaN for a plan saved before startedAt
// existed (those keep counting every matching task, as before).
const sinceMs = (plan) => Date.parse(plan?.startedAt || "");

// The plan's build tasks: those tagged with one of its step ids and created
// at or after the plan started. Step ids like s1 are reused by every plan of
// a project, so the start time is what keeps an older plan's tasks out.
function planTasks(project, plan) {
  const ids = new Set((plan?.steps || []).map((s) => s.id));
  const since = sinceMs(plan);
  return C.allTasks().filter((t) => t.project === project && t.mode !== "scout" && t.plan_step && ids.has(t.plan_step)
    && (!Number.isFinite(since) || Date.parse(t.created) >= since));
}

// Save a plan from the plan tool. A new goal is a new plan: it gets a fresh
// startedAt and no retro fields from the plan it replaces. The same goal is
// an update of one plan: it keeps startedAt (a legacy plan without one stays
// without one, so its existing tasks still count) and its retro fields.
export function savePlan(project, { goal, steps }) {
  const old = C.readPlan(project);
  const same = Boolean(old) && old.goal === goal;
  const plan = { goal, steps,
    ...(same ? { ...(old.startedAt ? { startedAt: old.startedAt } : {}),
      ...(old.retroAsked ? { retroAsked: old.retroAsked } : {}),
      ...(old.retroSaved ? { retroSaved: old.retroSaved } : {}) }
      : { startedAt: C.now() }) };
  C.writePlan(project, plan);
  return C.readPlan(project);
}

// Every step done or dropped, at least one of this plan's tasks merged, and
// no task of this plan's time still open (queued, running, in review, or
// done but not merged). Without startedAt, every open task of the project
// blocks, as before.
export function planComplete(project) {
  const plan = C.readPlan(project);
  if (!Array.isArray(plan?.steps) || !plan.steps.length) return false;
  if (!plan.steps.every((s) => s.status === "done" || s.status === "dropped")) return false;
  const since = sinceMs(plan);
  const open = C.allTasks().some((t) => t.project === project && t.mode !== "scout" && OPEN.has(t.state)
    && (!Number.isFinite(since) || Date.parse(t.created) >= since));
  if (open) return false;
  return planTasks(project, plan).some((t) => t.state === "merged");
}

export const RETRO_TEXT = `PLAN COMPLETE: every plan step is done and every builder task is merged. Before you report to the user, call retro(builders, foreman, all_opus) with a few honest, specific sentences each:
1. builders: did they loop? How were their quality and speed? Any major complaints?
2. foreman: any friction while delegating or managing builders, or when setting rules and specs?
3. all_opus: how much faster or better would Opus alone have done this? A hypothetical estimate of time and cost saved or lost because of foreman, with numbers.`;

// The retro request, once per plan: "" when the plan is not complete or was asked already.
export function retroPrompt(project) {
  try {
    if (!project || !planComplete(project)) return "";
    const plan = C.readPlan(project);
    if (plan.retroAsked) return "";
    C.writePlan(project, { ...plan, retroAsked: C.now() });
    return `\n\n${RETRO_TEXT}`;
  } catch { return ""; }
}

// When a task ended: an explicit finish time in its meta first (mergeOne
// records none today, so this is for metas that carry one), else its newest
// updated/t, else when its meta.json last changed — merging rewrites that
// file, so its mtime is the merge time. Null when none of these exists.
function taskEnd(t) {
  const fields = [t.mergedAt, t.discardedAt, t.finishedAt, t.endedAt];
  let ends = fields.map((v) => Date.parse(v || "")).filter(Number.isFinite);
  if (!ends.length) ends = [t.updated, t.t].map((v) => Date.parse(v || "")).filter(Number.isFinite);
  if (!ends.length) {
    try { ends = [fs.statSync(path.join(C.taskDir(t.id), "meta.json")).mtimeMs]; } catch { ends = []; }
  }
  return ends.length ? Math.max(...ends) : null;
}

// Facts for the review's header, from the plan's tasks.
function stats(project, plan) {
  const tasks = planTasks(project, plan);
  const starts = tasks.map((t) => Date.parse(t.created)).filter(Number.isFinite);
  const ends = tasks.map(taskEnd).filter(Number.isFinite);
  const end = ends.length ? Math.max(...ends) : Date.now();
  const minutes = starts.length ? Math.max(0, Math.round((end - Math.min(...starts)) / 60000)) : null;
  // The board's per-task cost: builder and critic runs, each priced at its own route.
  let cost = 0;
  try { const ids = new Set(tasks.map((t) => t.id)); for (const t of buildBoard(project).tasks) if (ids.has(t.id)) cost += t.cost || 0; } catch {}
  const models = [...new Set(tasks.map((t) => String(t.model || "").split("#")[0]).filter(Boolean))];
  return { tasks: tasks.length, merged: tasks.filter((t) => t.state === "merged").length, minutes, cost, models };
}

const slug = (s) => String(s || "project").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";

export function writeRetro(project, { builders, foreman, all_opus }, session = null) {
  const plan = C.readPlan(project) || {};
  const s = stats(project, plan);
  fs.mkdirSync(REVIEWS, { recursive: true });
  const day = C.now().slice(0, 10);
  let file = path.join(REVIEWS, `${day}-${slug(path.basename(project))}.md`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(REVIEWS, `${day}-${slug(path.basename(project))}-${n}.md`);
  const text = `# ${path.basename(project)}: ${plan.goal || "foreman run"}

- Date: ${C.now()}
- Project: ${project}
- Tasks: ${s.merged} merged of ${s.tasks}
- Wall time since the first task: ${s.minutes ?? "?"} min
- Builder cost (API prices): $${s.cost.toFixed(2)}
- Builder models: ${s.models.join(", ") || "?"}
- Planner session: ${session || "?"}

## Builders
${builders.trim()}

## Foreman
${foreman.trim()}

## All-Opus estimate
${all_opus.trim()}
`;
  fs.writeFileSync(file, text);
  C.writePlan(project, { ...plan, retroSaved: file });
  C.log("OPUS", "-", "retro", `review saved: ${file}`, { project });
  return file;
}
