#!/usr/bin/env node
// Data for the foreman dashboard plugin. Prints JSON.
//   snapshot.js board <dir>     plan, tasks, usage, recent talk for the repo holding <dir>
//   snapshot.js detail <id>     one task: spec, steps, questions, result
//   snapshot.js diff <id>       the task's unified diff
//   snapshot.js stop <id>       stop a running builder (keeps its work)
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";

const [cmd, arg] = process.argv.slice(2);
const print = (v) => process.stdout.write(JSON.stringify(v));

function repoOf(dir) { try { return C.repoRoot(dir); } catch { try { return C.git(dir, "rev-parse", "--show-toplevel"); } catch { return null; } } }
function questions(id) {
  const qd = path.join(C.taskDir(id), "questions"), ad = path.join(C.taskDir(id), "answers");
  if (!fs.existsSync(qd)) return [];
  return fs.readdirSync(qd).filter((f) => f.endsWith(".json")).map((f) => {
    const q = C.readJSON(path.join(qd, f)); const a = C.readJSON(path.join(ad, f));
    return { id: f.replace(".json", ""), ...q, answer: a?.text ?? null, answeredAt: a?.t ?? null };
  }).sort((a, b) => a.t.localeCompare(b.t));
}
const addTok = (a, b) => { for (const k of Object.keys(b)) a[k] = (a[k] || 0) + b[k]; return a; };
const zero = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

if (cmd === "board") {
  const project = repoOf(arg || process.cwd());
  const all = C.allTasks();
  const day = new Date().toISOString().slice(0, 10), month = day.slice(0, 7);
  const usage = { project: zero(), today: zero(), month: zero() };
  const tasks = [];
  for (const m of all) {
    const ev = C.events(m.id); const u = { ...ev.tokens, cost: ev.cost };
    if (m.created?.startsWith(day)) addTok(usage.today, u);
    if (m.created?.startsWith(month)) addTok(usage.month, u);
    if (m.project !== project) continue;
    addTok(usage.project, u);
    const qs = questions(m.id);
    tasks.push({ id: m.id, title: m.title, state: m.state, mode: m.mode, progress: m.progress || "", waiting: m.waiting || "",
      files: m.files || [], depends_on: m.depends_on || [], plan_step: m.plan_step, created: m.created, started: m.started || null,
      lastAt: ev.lastAt, steps: ev.steps.length, usage: u,
      openQuestion: qs.find((q) => !q.answer)?.question || null, questions: qs.length, session: m.session,
      stalled: m.state === "running" && !!m.stallReported && (!ev.lastAt || Date.parse(ev.lastAt) <= Date.parse(m.stallReported)), worktree: m.branch ? m.cwd : null });
  }
  tasks.sort((a, b) => b.created.localeCompare(a.created));
  const ids = new Set(tasks.map((t) => t.id));
  let talk = [];
  if (fs.existsSync(C.LOG)) {
    const lines = fs.readFileSync(C.LOG, "utf8").trim().split("\n").slice(-600);
    talk = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && (ids.has(e.from) || ids.has(e.to) || (e.to === "PLAN" && e.project === project))).slice(-150);
  }
  print({ project, plan: project ? C.readPlan(project) : null, tasks, usage, talk, maxParallel: Number.isFinite(C.MAX_PARALLEL) ? C.MAX_PARALLEL : null, at: C.now() });
} else if (cmd === "detail") {
  const m = C.meta(arg); if (!m) { print({ error: "unknown task" }); process.exit(0); }
  const ev = C.events(arg); let diffstat = "";
  if (m.branch && m.base) { try { C.commitWorktree(arg); diffstat = C.git(m.project, "diff", "--stat", `${m.base}..${m.branch}`); } catch {} }
  print({ meta: m, spec: fs.readFileSync(path.join(C.taskDir(arg), "spec.md"), "utf8"), steps: ev.steps.slice(-200),
    usage: { ...ev.tokens, cost: ev.cost }, questions: questions(arg), done: C.readJSON(path.join(C.taskDir(arg), "done.json")), diffstat });
} else if (cmd === "diff") {
  const m = C.meta(arg); let diff = "";
  if (m?.branch && m.base) {
    try { C.commitWorktree(arg); diff = C.git(m.project, "diff", `${m.base}..${m.branch}`); }
    catch { try { diff = C.git(m.project, "diff", `${m.base}...HEAD`); } catch {} }
  }
  print({ diff: diff.slice(0, 90000), cut: diff.length > 90000 });
} else if (cmd === "stop") {
  const msg = await C.stopTask(arg, "stopped from dashboard");
  C.sweepExits();
  print({ ok: true, msg });
} else {
  print({ error: `unknown command ${cmd}` });
}
