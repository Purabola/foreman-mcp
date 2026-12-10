#!/usr/bin/env node
// Data for the foreman dashboard plugin. Prints JSON.
//   snapshot.js board <dir>     plan, tasks, usage, recent talk for the repo holding <dir>
//   snapshot.js detail <id>     one task: spec, steps, questions, result
//   snapshot.js diff <id>       the task's unified diff
//   snapshot.js stop <id>       stop a running builder (keeps its work)
// Actions for the Claude Code plugin (docs/plugin-design.md, "Interfaces").
// Each prints { ok: true, ... } or { ok: false, error }:
//   snapshot.js own <dir> <sessionId> [oldId...]  this session owns the project;
//                                           oldIds: the ids it had before /clear
//   snapshot.js disown <dir> <sessionId>    drop the claim if it is this session's
//   snapshot.js subagent <agentId> <taskId...>  these tasks were delegated by a
//                                           subagent: the watcher leaves their
//                                           events to the subagent's wait_any
//   snapshot.js subagent-done <agentId>     the subagent ended: its tasks go back
//                                           to the main session's wakes
//   snapshot.js answer <taskId> <qid> <text>  answer a builder question as the user
//   snapshot.js note <taskId> <text>        a note from the user to a running builder
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";
import * as ops from "./ops.js";
import * as O from "./owner.js";

const [cmd, arg, ...rest] = process.argv.slice(2);
const print = (v) => process.stdout.write(JSON.stringify(v));
// Missing arguments are the caller's bug: say so, exit code 1, return false.
function hasArgs(n, usage) {
  const given = [arg, ...rest].slice(0, n);
  if (given.length === n && given.every((v) => v !== undefined && v !== "")) return true;
  print({ ok: false, error: `usage: snapshot.js ${usage}` });
  process.exitCode = 1;
  return false;
}
// Run one plugin action: { ok: true, ...result } or { ok: false, error }, exit 0 either way.
async function action(fn) {
  try { print({ ok: true, ...(await fn()) }); }
  catch (e) { print({ ok: false, error: String(e?.message || e) }); }
}

function repoOf(dir) { try { return C.repoRoot(dir); } catch { try { return C.git(dir, "rev-parse", "--show-toplevel"); } catch { return null; } } }
function questions(id) {
  const qd = path.join(C.taskDir(id), "questions"), ad = path.join(C.taskDir(id), "answers");
  if (!fs.existsSync(qd)) return [];
  return fs.readdirSync(qd).filter((f) => f.endsWith(".json")).map((f) => {
    const q = C.readJSON(path.join(qd, f)); const a = C.readJSON(path.join(ad, f));
    // A corrupt or half-written question file is skipped, not a crash.
    if (!q || typeof q !== "object") return null;
    return { id: f.replace(".json", ""), ...q, answer: a?.text ?? null, answeredAt: a?.t ?? null };
  }).filter(Boolean).sort((a, b) => String(a.t || "").localeCompare(String(b.t || "")));
}
// The range of the task's diff: the merge commit once merged (its branch is
// gone), else base..branch. Null for a task with no branch.
function diffRange(m) {
  if (m.state === "merged" && m.mergeCommit) return `${m.mergeCommit}^1..${m.mergeCommit}`;
  if (m.branch && m.base) return `${m.base}..${m.branch}`;
  return null;
}
const noDiffNote = (m) => (m.mode === "build" ? "not started yet: no diff" : "scout tasks have no diff");
// Commit what the builder left, unless the task is merged (nothing to commit).
function commitFirst(m) { if (m.state !== "merged") { try { C.commitWorktree(m.id); } catch {} } }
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
  tasks.sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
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
  const range = diffRange(m);
  if (range) { commitFirst(m); try { diffstat = C.git(m.project, "diff", "--stat", range); } catch {} }
  else diffstat = noDiffNote(m);
  let spec = "";
  try { spec = fs.readFileSync(path.join(C.taskDir(arg), "spec.md"), "utf8"); } catch {}
  print({ meta: m, spec, steps: ev.steps.slice(-200),
    usage: { ...ev.tokens, cost: ev.cost }, questions: questions(arg), done: C.readJSON(path.join(C.taskDir(arg), "done.json")), diffstat });
} else if (cmd === "diff") {
  const m = C.meta(arg);
  const range = m ? diffRange(m) : null;
  if (!m) print({ diff: "", cut: false, error: "unknown task" });
  else if (!range) print({ diff: "", cut: false, note: noDiffNote(m) });
  else {
    let diff = "";
    commitFirst(m);
    try { diff = C.git(m.project, "diff", range); } catch {}
    print({ diff: diff.slice(0, 90000), cut: diff.length > 90000 });
  }
} else if (cmd === "stop") {
  if (hasArgs(1, "stop <taskId>")) await action(async () => {
    const msg = await ops.stop({ task: arg, by: "USER" });
    // ops.stop says "<id> is <state>, not running" when there was nothing to stop.
    if (msg.startsWith(`${arg} is `) && msg.endsWith(", not running")) throw new Error(msg);
    return { msg };
  });
} else if (cmd === "own") {
  if (hasArgs(2, "own <dir> <sessionId> [oldId...]")) await action(async () => {
    const project = C.repoRoot(path.resolve(arg));
    return { project, owner: O.claim(project, rest[0], rest.slice(1).filter(Boolean)) };
  });
} else if (cmd === "subagent") {
  if (hasArgs(2, "subagent <agentId> <taskId...>")) await action(async () => {
    const marked = [];
    for (const id of rest.filter(Boolean)) {
      if (!/^[\w-]+$/.test(id) || !C.meta(id)) continue;
      C.setMeta(id, { plannerAgent: arg });
      marked.push(id);
    }
    return { marked };
  });
} else if (cmd === "subagent-done") {
  // The subagent ended: its tasks that are still open go back to the main
  // session (the watcher wakes it for them from now on).
  if (hasArgs(1, "subagent-done <agentId>")) await action(async () => {
    const released = [];
    for (const m of C.allTasks()) {
      if (m.plannerAgent !== arg) continue;
      C.setMeta(m.id, { plannerAgent: null });
      released.push(m.id);
    }
    return { released };
  });
} else if (cmd === "disown") {
  if (hasArgs(2, "disown <dir> <sessionId>")) await action(async () => {
    const project = C.repoRoot(path.resolve(arg));
    const dropped = O.drop(project, rest[0]);
    return { project, dropped, owner: O.readOwner(project) };
  });
} else if (cmd === "answer") {
  if (hasArgs(3, "answer <taskId> <qid> <text>")) await action(async () => {
    const [qid, ...words] = rest;
    // ops.answer checks the question and refuses a second answer. notify:
    // false, because the plugin tells Opus with its own [foreman] message.
    return { msg: await ops.answer({ task: arg, questionId: qid, text: words.join(" "), by: "USER", notify: false }) };
  });
} else if (cmd === "note") {
  if (hasArgs(2, "note <taskId> <text>")) await action(async () => ({ msg: await ops.note({ task: arg, text: rest.join(" "), by: "USER" }) }));
} else {
  print({ error: `unknown command ${cmd}` });
}
