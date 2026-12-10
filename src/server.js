#!/usr/bin/env node
// foreman-mcp: bridge between a planner (Claude Code / Opus) and builders
// (OpenCode / DeepSeek). Run as `foreman-mcp planner` or `foreman-mcp builder`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as C from "./core.js";
import * as ops from "./ops.js";
import { need } from "./ops.js";
import * as R from "./rules.js";
import * as RV from "./review.js";

const role = process.argv[2] || "planner";
const server = new McpServer({ name: `foreman-${role}`, version: "0.1.0" });
const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
const wrap = (fn) => async (a) => { try { return await fn(a); } catch (e) { return fail(String(e.message || e)); } };

// Start the MCP server only when this file is the program being run (by path or
// through the bin symlink). A test imports the helpers below without starting it.
const isEntry = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isEntry) {
  if (role === "planner") planner(); else builder();
  await server.connect(new StdioServerTransport());
}

// ─────────────────────── wait_any output helpers ───────────────────────
function fmtEvent(e) {
  const m = C.meta(e.task) || {};
  if (e.kind === "user_action") return `USER ACTION on ${e.task} (${m.title}): ${e.text}`;
  if (e.kind === "question") return `QUESTION from ${e.task} (${m.title}) — question_id ${e.qid}\n${e.question}\nOptions: ${(e.options || []).join(" | ") || "-"}\nBuilder's default: ${e.my_default}\n→ answer(task_id="${e.task}", question_id="${e.qid}", text=...)`;
  if (e.kind === "done") return `DONE ${e.task} (${m.title})\nSummary: ${e.summary}\nRisks: ${e.risks || "-"}\nDefaults taken without your answer: ${(e.defaults || []).join("; ") || "none"}${m.branch ? `\nWorktree: ${m.cwd}` : ""}${e.artifacts?.length ? `\nArtifacts: ${e.artifacts.map((a) => path.resolve(m.cwd, a)).join(", ")}` : ""}\n→ call result("${e.task}") to review.`;
  return `${e.kind.toUpperCase()} ${e.task} (${m.title}): ${e.text}`;
}

// "reviewing (round N/3)" for a task in the visual review loop.
export function reviewingLabel(t) { return `reviewing (round ${t.review?.round || 1}/${RV.MAX_ROUNDS})`; }

const runningTasks = () => C.allTasks().filter((t) => t.state === "running");

// Questions with no answer yet, across the tasks that are running, oldest first.
// A question file tasks/<id>/questions/<qid>.json with no matching
// tasks/<id>/answers/<qid>.json is still waiting for the planner.
export function openQuestions(tasks = runningTasks()) {
  const out = [];
  for (const m of tasks) {
    const qd = path.join(C.taskDir(m.id), "questions");
    let files = [];
    try { files = fs.readdirSync(qd).filter((f) => f.endsWith(".json")); } catch { continue; }
    for (const f of files) {
      if (fs.existsSync(path.join(C.taskDir(m.id), "answers", f))) continue;
      const q = C.readJSON(path.join(qd, f), {});
      out.push({ kind: "question", task: m.id, qid: f.replace(/\.json$/, ""),
        question: q.question || "", options: q.options || [], my_default: q.my_default || "", t: q.t || "" });
    }
  }
  return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

// The OPEN QUESTIONS block for a wait_any result, or "". Questions already in the
// same result as inbox events are not listed twice.
export function openQuestionsText(events = [], open = openQuestions()) {
  const shown = new Set(events.filter((e) => e.kind === "question").map((e) => `${e.task}/${e.qid}`));
  const rest = open.filter((q) => !shown.has(`${q.task}/${q.qid}`));
  return rest.length ? `OPEN QUESTIONS (not answered yet):\n\n${rest.map(fmtEvent).join("\n\n---\n\n")}` : "";
}

// wait_any's timeout line: a builder sitting on an unanswered question says so
// instead of showing stale progress text.
export function waitingLine(running, open = []) {
  const newest = new Map();
  for (const q of open) newest.set(q.task, q); // oldest first, so the newest wins
  const parts = running.map((t) => {
    const q = newest.get(t.id);
    const what = q ? `waiting for your answer to ${q.qid}`
      : t.state === "queued" ? "queued: " + t.waiting : t.state === "reviewing" ? reviewingLabel(t) : t.progress || "no progress note";
    return `${t.id} (${t.title}, ${what})`;
  });
  return `No events yet. Still running: ${parts.join("; ")}. Call wait_any again.`;
}

// ─────────────────────── placeholder warnings ───────────────────────
// A spec may legitimately contain a marker like ${YYYYMMDD} (a run-id format),
// so a placeholder is a warning, not a rejection: refusing the whole call once
// made Opus rewrite a 67 KB batch (3 minutes, ~17k output tokens). The tasks
// start as normal and the tool result ends with the warning.
const PLACEHOLDER = /@[A-Z][A-Z0-9_]{2,}@|\{\{\s*[\w.-]+\s*\}\}|<<[A-Z][A-Z0-9_]{2,}>>|\$\{[A-Z][A-Z0-9_]{2,}\}/;

// Template text a builder sent to done instead of its report.
const DONE_FILLER = /<[a-z]+(?: [a-z'/-]+){3,}>|^\s*(placeholder|todo|tbd|\.\.\.|summary|risks)\s*$/i;
export function doneFiller(text) {
  const m = String(text || "").match(DONE_FILLER);
  return m ? m[0].trim() : "";
}

// `label` reads as "<label> contains <match>": "task k1 spec", "common_spec".
export function placeholderWarning(label, spec) {
  const m = spec.match(PLACEHOLDER);
  if (!m) return "";
  return `Warning: ${label} contains ${m[0]}, which looks like an unexpanded placeholder. If it was meant literally, ignore this; otherwise send the fix with reply(task_id, ...).`;
}

// ───────────────────────── planner face (Claude Code) ─────────────────────────
function planner() {
  const root = (p) => C.repoRoot(p || process.cwd());
  const warnText = (warnings) => {
    const lines = warnings.filter(Boolean);
    return lines.length ? `\n${lines.join("\n")}` : "";
  };

  const taskShape = {
    title: z.string().describe("Short task name"),
    spec: z.string().describe("Full spec: goal, context, interfaces, acceptance checks. The builder sees only this. To show it a picture (mock-up, reference, bug screenshot), give the absolute image path here: builders open images with their read tool and see them."),
    files: z.array(z.string()).default([]).describe("Files this task owns (repo-relative). Builder must ask before touching others."),
    test_cmd: z.string().optional().describe("Command that proves the task works, run from repo root"),
    mode: z.enum(["build", "scout"]).default("build"),
    plan_step: z.string().optional().describe("Id of the plan step this task belongs to"),
    effort: z.enum(C.BUILDER_EFFORTS).optional().describe(`Builder reasoning effort (default ${C.BUILDER_VARIANT || "the provider's own"}): low for wiring, glue and small fixes; high for everything else.${C.EFFORT_CAP !== "max" ? ` max runs as ${C.EFFORT_CAP} (FOREMAN_EFFORT_CAP): on hard tasks it took about 1.7x as long for a small quality gain. When precision matters, say how in the spec (integer milliseconds, exact boundary rules, strict input checks).` : " max only for hard algorithmic work."}`),
    max_minutes: z.number().positive().optional().describe(`Time budget in minutes. Scout tasks default to ${C.SCOUT_MAX_MINUTES} and are stopped at the limit, their last text kept as partial findings. Build tasks have no default and are never killed; past the budget you get one STALLED-style event.`),
    kind: z.enum(C.TASK_KINDS).default("other").describe("Set it on every task. interface = a quick first task that writes the shared types, interfaces and signatures the others build against (effort defaults to low); ui = screens, menus, HUD, layout; render = canvas/WebGL/drawing components; logic = rules, state, maths; wiring = glue, config, plumbing, the entry point that assembles the app; other. The builder gets the kind's definition-of-done checklist. render tasks attach screenshots of their review_states for you to look at in result (no critic). A task with visual_review (default for ui) goes through the visual review loop: the builder screenshots every review_states entry, an adversarial critic (the builder model) checks them (up to 3 rounds), and you get one DONE marked VISUAL REVIEW with the screenshot paths. A wiring or ui task (or any visual_review task) may not depend on logic, render or ui build tasks unless needs_merged is true: build it in parallel against an interface task."),
    skills: z.array(z.string()).default([]).describe('Builder skills to load first, e.g. "ui-guidance", "canvas-rendering", "robustness", "verify-math". kind ui adds ui-guidance and kind render adds canvas-rendering automatically.'),
    review_states: z.array(z.string()).default([]).describe('For visual_review tasks and render tasks: the states the builder must screenshot, e.g. ["menu", "rally", "point scored", "game over", "paused"]. Default ["main screen"].'),
    visual_review: z.boolean().optional().describe("The critic loop on this task's screenshots (default true for kind ui, false otherwise; any build task may set true). Put visual_review: true on the task that assembles the runnable app (usually the wiring task), with review_states for the whole app's screens; component tasks (kind render) only attach screenshots. false turns the loop off."),
    needs_merged: z.boolean().optional().describe("Set true only when a wiring/ui/visual_review task truly needs the merged code of the logic, render or ui tasks it depends on. Without it foreman refuses such a dependency: build the task in parallel against the interface task instead."),
  };
  function queueOne({ needs_merged, ...t }, proj, deps) {
    const id = C.createTask({ ...t, project: proj, depends_on: deps });
    created.add(id);
    return id;
  }

  // ── whose events are these? ──
  // The inbox and the task list are shared by every planner on this machine.
  // A planner takes only events of its own project's tasks (the git root of the
  // folder it runs in) and of tasks it created itself; the rest stay in the
  // inbox for their own planner. Without this, two planners steal each other's
  // DONE events and wait out their timeouts (seen in the 2026-12-08 bench pilot).
  const created = new Set();
  let ownRoot;
  const plannerRoot = () => {
    if (ownRoot !== undefined) return ownRoot;
    try { ownRoot = fs.realpathSync(root()); } catch { ownRoot = null; }
    return ownRoot;
  };
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const mine = (taskId) => {
    if (created.has(taskId)) return true;
    const own = plannerRoot();
    if (!own) return true;
    const m = C.meta(taskId);
    if (!m?.project) return true; // a task that is gone: nobody else will want its event
    return real(m.project) === own;
  };
  // The same rule for every other tool: a planner acts only on its own
  // project's tasks. Mutating tools refuse another project's task; read-only
  // tools show it with a label, so a wrong id cannot pass for this project's.
  const otherProject = (taskId) => {
    const m = C.meta(taskId);
    return `task ${taskId} belongs to project ${m?.project}; this planner works on ${plannerRoot()}`;
  };
  const ownOnly = (taskId) => { if (!mine(taskId)) throw new Error(`${otherProject(taskId)}. Use that project's planner.`); };
  const otherLabel = (taskId) => (mine(taskId) ? "" : `NOTE: ${otherProject(taskId)}. Read-only view.\n`);
  const cost = (t, ev = C.events(t.id)) => C.costText(ev, t.route);
  function startedReport(ids) {
    C.scheduleQueue();
    return ids.map((id) => { const m = C.meta(id);
      return `${id}  ${m.state === "running" ? "started" : "queued — " + (m.waiting || "")}  ${m.title}`; }).join("\n");
  }

  server.tool("delegate",
    "Hand one task to a builder. mode=build runs in its own git worktree + branch; mode=scout is read-only in the main checkout (use it to have code read and summarised instead of reading it yourself). Starts at once, or queues if its files are taken by a running builder or depends_on tasks are not merged yet. Then call wait_any.",
    { ...taskShape,
      depends_on: z.array(z.string()).default([]).describe("Task ids that must be merged (build) or done (scout) first. A wiring/ui/visual_review task may depend on interface or other tasks; on logic, render or ui tasks only with needs_merged: true"),
      project: z.string().optional().describe("Repo path; defaults to the current project") },
    wrap(async ({ depends_on, project, ...t }) => {
      const proj = root(project);
      const refused = C.wiringGuard(t, depends_on.map(C.meta));
      if (refused) return fail(`Not created. ${refused}`);
      const warns = warnText([placeholderWarning(`task "${t.title}" spec`, t.spec)]);
      const id = queueOne(t, proj, depends_on);
      const dirty = C.git(proj, "status", "--porcelain") ? "\nNote: the project checkout has uncommitted changes; builders work from its last commit and do not see them." : "";
      return ok(startedReport([id]) + dirty + "\nCall wait_any to get questions and results." + warns);
    }));

  server.tool("delegate_batch",
    "Hand several tasks to builders in one call. Give each task a short `key`; `after` lists keys (from this batch) or task ids that must be merged first. Foreman starts every task it can now (no limit on parallel builders; tasks whose files overlap a running builder wait) and starts the rest automatically as their dependencies are merged and files free up.",
    { tasks: z.array(z.object({ ...taskShape, key: z.string(), after: z.array(z.string()).default([]).describe("Keys from this batch or task ids that must be merged first. Same rule as depends_on: a wiring/ui/visual_review task may wait on interface or other tasks, on logic, render or ui tasks only with needs_merged: true") })).min(1),
      common_spec: z.string().optional().describe("Text shared by every task in this batch (rules, context, style). Put before each task's own spec."),
      project: z.string().optional() },
    wrap(async ({ tasks, common_spec, project }) => {
      const proj = root(project); const keyToId = {}; const ids = [];
      const warns = warnText([
        ...(common_spec ? [placeholderWarning("common_spec", common_spec)] : []),
        ...tasks.map((t) => placeholderWarning(`task ${t.key} spec`, t.spec)),
      ]);
      if (common_spec) tasks = tasks.map((t) => ({ ...t, spec: `${common_spec.trim()}\n\n--- THIS TASK ---\n${t.spec}` }));
      const keys = new Set(tasks.map((t) => t.key));
      for (const t of tasks) for (const a of t.after) if (!keys.has(a) && !C.meta(a)) return fail(`Task ${t.key}: unknown dependency "${a}"`);
      // The wiring guard runs on the whole batch before anything is created, so
      // the planner can fix every offender and resend the batch once.
      const byKey = new Map(tasks.map((t) => [t.key, t]));
      const refused = tasks.map((t) => C.wiringGuard(t, t.after.map((a) => byKey.get(a) || C.meta(a)))).filter(Boolean);
      if (refused.length) return fail(`Batch refused; no task was created. Fix ${refused.length === 1 ? "this task" : `these ${refused.length} tasks`} and send the whole batch again:\n${refused.map((r) => `- ${r}`).join("\n")}`);
      // create in dependency order so ids exist before dependants
      const pending = [...tasks]; let guard = 0;
      while (pending.length && guard++ < 1000) {
        const i = pending.findIndex((t) => t.after.every((a) => keyToId[a] || C.meta(a)));
        if (i < 0) return fail("Dependency cycle in batch.");
        const { key, after, ...t } = pending.splice(i, 1)[0];
        const id = queueOne(t, proj, after.map((a) => keyToId[a] || a));
        keyToId[key] = id; ids.push(id);
      }
      const dirty = C.git(proj, "status", "--porcelain") ? "\nNote: the project checkout has uncommitted changes; builders do not see them." : "";
      return ok(`key → task\n${Object.entries(keyToId).map(([k, v]) => `${k} → ${v}`).join("\n")}\n\n${startedReport(ids)}${dirty}\nCall wait_any.${warns}`);
    }));

  server.tool("plan",
    "Set or replace the project plan shown on the user's dashboard. Steps are the user-level checklist (features/milestones), not builder tasks. Call at the start of work and when the plan changes.",
    { goal: z.string(), steps: z.array(z.object({ id: z.string(), title: z.string(),
        status: z.enum(["todo", "doing", "done", "blocked", "dropped"]).default("todo"), note: z.string().optional() })),
      project: z.string().optional() },
    wrap(async ({ goal, steps, project }) => {
      const proj = root(project); C.writePlan(proj, { goal, steps });
      C.log("OPUS", "PLAN", "plan", `${goal}\n${steps.map((s) => `[${s.status}] ${s.id}: ${s.title}`).join("\n")}`, { project: proj });
      return ok(`Plan saved (${steps.length} steps).`);
    }));

  server.tool("rules",
    "The project's working rules for builders, in <project>/.foreman/rules.md (never committed). Foreman puts them above every builder's spec under \"## Project rules\", so set conventions every task shares once (style, test commands, file layout, mistakes builders keep making) and stop repeating them in specs. get: read them (do this at the start of a session). set: replace them with `text` (send the full new text; read first and edit, never drop rules blindly; empty text clears them). The user can also edit them in the dashboard.",
    { action: z.enum(["get", "set"]), text: z.string().optional().describe("For set: the complete new rules (markdown, max 16 KB)"), project: z.string().optional() },
    wrap(async ({ action, text, project }) => {
      const proj = root(project);
      if (action === "get") {
        const r = R.readRules(proj);
        return ok(r.text ? `Project rules (${r.path}):\n\n${r.text}` : `No project rules set (${r.path}).`);
      }
      if (text === undefined) return fail("set needs text (the complete new rules; empty text clears them).");
      const r = R.writeRules(proj, text);
      C.log("OPUS", "-", "rules", r.text ? `project rules set (${r.text.split("\n").length} lines)` : "project rules cleared");
      return ok(r.text ? `Saved ${r.path}. Every builder started from now on gets these rules above its spec.` : `Cleared the project rules (${r.path}).`);
    }));

  server.tool("plan_step", "Update one plan step's status or note.",
    { id: z.string(), status: z.enum(["todo", "doing", "done", "blocked", "dropped"]), note: z.string().optional(), project: z.string().optional() },
    wrap(async ({ id, status, note, project }) => {
      const proj = root(project); const plan = C.readPlan(proj);
      if (!plan) return fail("No plan yet. Call plan first.");
      const st = plan.steps.find((s) => s.id === id); if (!st) return fail(`No step ${id}.`);
      st.status = status; if (note !== undefined) st.note = note;
      C.writePlan(proj, plan); C.log("OPUS", "PLAN", "plan_step", `${id} → ${status}${note ? `: ${note}` : ""}`, { project: proj });
      return ok("Updated.");
    }));

  server.tool("board", "One compact overview of the current project: plan, every open task (running, queued with reason, waiting on you, done awaiting review), and builder cost.",
    { project: z.string().optional() },
    wrap(async ({ project }) => {
      C.sweepExits(); const proj = root(project); const plan = C.readPlan(proj);
      const all = C.allTasks().filter((t) => project ? real(t.project) === real(proj) : mine(t.id));
      const ts = all.filter((t) => !["merged", "discarded"].includes(t.state));
      const sum = { cost: 0, tokens: {} };
      for (const t of all) {
        const own = C.events(t.id);
        const crit = RV.criticEvents(t); // visual-review critic runs count to their task
        const ev = { cost: own.cost + crit.cost, tokens: Object.fromEntries(Object.entries(own.tokens).map(([k, n]) => [k, n + (crit.tokens[k] || 0)])) };
        sum.cost += ev.cost;
        // Only $0 runs (Go plan) count towards the API-equivalent figure.
        if (!(ev.cost > 0)) for (const [k, n] of Object.entries(ev.tokens)) sum.tokens[k] = (sum.tokens[k] || 0) + n;
      }
      const planTxt = plan ? `PLAN: ${plan.goal}\n${plan.steps.map((s) => `  [${s.status}] ${s.id}: ${s.title}${s.note ? ` — ${s.note}` : ""}`).join("\n")}` : "PLAN: (none — call plan)";
      const taskTxt = ts.map((t) => `  ${t.id} ${t.state.padEnd(8)}${t.kind && t.kind !== "other" ? ` [${t.kind}]` : ""} ${t.title}${t.state === "queued" ? ` — ${t.waiting}` : t.state === "reviewing" ? ` — ${reviewingLabel(t)}` : ` — ${t.progress || ""}`}`).join("\n") || "  (none)";
      const apiNote = Object.values(sum.tokens).some((n) => n > 0) ? ` (+ Go plan runs ≈$${C.apiCost(sum.tokens).toFixed(4)} at API prices)` : "";
      return ok(`${planTxt}\n\n${R.rulesSummary(proj)}\n\nTASKS:\n${taskTxt}\n\nBuilder cost for this project: $${sum.cost.toFixed(4)}${apiNote}`);
    }));

  server.tool("wait_any",
    "Block until a builder needs you: a question, a finished task, a stopped builder, or a STALLED builder (no new step for 5 min). Returns all waiting events. Keep timeout_s at 120-180: interactive clients move longer calls to the background. On timeout it returns each builder's progress; call it again.",
    { timeout_s: z.number().default(150) },
    wrap(async ({ timeout_s }) => {
      const end = Date.now() + timeout_s * 1000;
      while (true) {
        C.sweepExits();
        const files = fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).sort()
          .filter((f) => { const e = C.readJSON(path.join(C.INBOX, f), null); return !e || mine(e.task); });
        const running = C.allTasks().filter((t) => ["running", "queued", "reviewing"].includes(t.state) && mine(t.id));
        const open = openQuestions(running.filter((t) => t.state === "running"));
        if (files.length) {
          const evs = files.map((f) => { const e = C.readJSON(path.join(C.INBOX, f), null); fs.rmSync(path.join(C.INBOX, f), { force: true }); return e; }).filter(Boolean);
          const text = evs.map(fmtEvent).join("\n\n---\n\n");
          const block = openQuestionsText(evs, open);
          return ok(block ? `${text}\n\n${block}` : text);
        }
        if (!running.length) return ok("No builders running and no events.");
        if (Date.now() > end) {
          const text = waitingLine(running, open);
          const block = openQuestionsText([], open);
          return ok(block ? `${text}\n\n${block}` : text);
        }
        await C.sleep(1500);
      }
    }));

  server.tool("answer", "Answer a builder's question. Unblocks it at once.",
    { task_id: z.string(), question_id: z.string(), text: z.string() },
    wrap(async ({ task_id, question_id, text }) => { ownOnly(task_id); return ok(await ops.answer({ task: task_id, questionId: question_id, text, by: "OPUS" })); }));

  server.tool("status", "List this project's open tasks, or show one task's recent steps and cost.",
    { task_id: z.string().optional() },
    wrap(async ({ task_id }) => {
      C.sweepExits();
      if (!task_id) {
        const open = C.allTasks().filter((t) => !["merged", "discarded"].includes(t.state));
        const ts = open.filter((t) => mine(t.id));
        const hidden = open.length - ts.length;
        const list = ts.map((t) => `${t.id}  ${t.state.padEnd(8)} ${t.mode.padEnd(5)} ${cost(t)}  ${t.title}  — ${t.state === "queued" ? t.waiting || "" : t.state === "reviewing" ? reviewingLabel(t) : t.progress || ""}`).join("\n") || "No open tasks.";
        return ok(hidden ? `${list}\n(${hidden} open task${hidden > 1 ? "s" : ""} of other projects not shown)` : list);
      }
      const m = need(task_id); const ev = C.events(task_id);
      return ok(`${otherLabel(task_id)}${m.id} ${m.state} ${m.mode}${m.effort ? ` effort ${m.effort}${C.cappedEffort(m.effort) !== m.effort ? ` (runs as ${C.cappedEffort(m.effort)})` : ""}` : ""} cost ${cost(m, ev)}\nprogress: ${m.progress || "-"}\nlast steps:\n${ev.lines.slice(-15).join("\n")}`);
    }));

  server.tool("result", "Review a finished task: builder summary, diff stat, and the acceptance test output (run now in the worktree).",
    { task_id: z.string() },
    wrap(async ({ task_id }) => {
      C.sweepExits(); const m = need(task_id);
      const done = C.readJSON(path.join(C.taskDir(task_id), "done.json"), {});
      const ev = C.events(task_id);
      let out = `${otherLabel(task_id)}${m.id} ${m.title} [${m.state}] cost ${cost(m, ev)}\nSummary: ${done.summary || ev.lastText.slice(0, 1500) || "-"}\nRisks: ${done.risks || "-"}\n`;
      if (m.mode === "scout") return ok(out + `\nFull answer:\n${C.clip(done.summary || ev.lastText, 8000)}`);
      C.commitWorktree(task_id);
      // The builder's summary was written before foreman committed its work
      // (on exit or just now), so it may call the changes uncommitted.
      const commits = C.foremanCommits(m);
      if (commits.length) out += `foreman committed the worktree as ${commits.join(", ")} (after the builder's summary, which may call these changes uncommitted)\n`;
      out += `Worktree: ${m.cwd}  (branch ${m.branch})\n`;
      if (done.artifacts?.length) out += `Artifacts (open these to check visual output):\n${done.artifacts.map((a) => `  ${path.resolve(m.cwd, a)}${fs.existsSync(path.resolve(m.cwd, a)) ? "" : "  (missing)"}`).join("\n")}\n`;
      const review = RV.reviewText(m);
      if (review) {
        const crit = RV.criticEvents(m);
        out += `${review}${m.review?.critics?.length ? `\nCritic runs: ${m.review.critics.length}, cost ${C.costText(crit, m.route)}` : ""}\n`;
      }
      out += `\nDiff stat:\n${C.git(m.project, "diff", "--stat", `${m.base}..${m.branch}`) || "(no changes)"}\n`;
      const extra = C.unlistedFiles(m);
      if (extra.length && m.files?.length) out += `Touched files outside its list: ${extra.join(", ")}\n`;
      if (m.test_cmd) {
        let t; try { t = "PASS\n" + execSync(m.test_cmd, { cwd: m.cwd, encoding: "utf8", stdio: "pipe", timeout: 300000 }); }
        catch (e) { t = `FAIL (exit ${e.status})\n${e.stdout || ""}${e.stderr || ""}`; }
        out += `\nTest \`${m.test_cmd}\`: ${C.clip(t, 2500)}`;
      }
      return ok(out);
    }));

  server.tool("diff", "Show the task's diff (whole or one file). Prefer one file at a time to save tokens.",
    { task_id: z.string(), path: z.string().optional() },
    wrap(async ({ task_id, path: p }) => {
      const m = need(task_id); C.commitWorktree(task_id);
      const args = ["diff", `${m.base}..${m.branch}`]; if (p) args.push("--", p);
      return ok(otherLabel(task_id) + C.clip(C.git(m.project, ...args) || "(no changes)", 12000));
    }));

  server.tool("reply", "Send a follow-up instruction to a builder in its same session (review fixes, next step). If the builder is still running (for example it just sent DONE and is closing), the message is queued and delivered the moment its run ends. Restarts a stopped builder.",
    { task_id: z.string(), message: z.string() },
    wrap(async ({ task_id, message }) => { ownOnly(task_id); return ok(await ops.reply({ task: task_id, text: message, by: "OPUS" })); }));

  server.tool("note", "Tell a RUNNING builder something now, without stopping it (a bug you found in its scope, a changed requirement). It reaches the builder before its next model call. For a stopped or finished builder use reply().",
    { task_id: z.string(), text: z.string() },
    wrap(async ({ task_id, text }) => { ownOnly(task_id); return ok(await ops.note({ task: task_id, text, by: "OPUS" })); }));

  server.tool("reopen", "Continue a MERGED task in its same builder session (it keeps its context) on a fresh branch from the current HEAD. Use for follow-up rounds instead of a new task with the spec re-sent.",
    { task_id: z.string(), message: z.string().describe("What to do in this round") },
    wrap(async ({ task_id, message }) => {
      const m = need(task_id); ownOnly(task_id);
      if (m.state !== "merged") return fail(`${task_id} is ${m.state}. reopen is for merged tasks; use reply() otherwise.`);
      if (m.mode !== "build") return fail("Only build tasks can be reopened.");
      const round = (m.round || 1) + 1;
      const base = C.git(m.project, "rev-parse", "HEAD");
      const branch = `foreman/${task_id}-r${round}`;
      // The builder's OpenCode session remembers its first folder as the
      // shell's default working directory, so a round in a new folder starts
      // with failing shell calls. Reuse the round-1 path when it is free.
      const cwd = C.reopenPath(m.project, task_id, round);
      if (m.files?.length) { const c = C.claimCheck(m.project, task_id, m.files); if (c.length) return fail(`Files busy: ${c.join(", ")}`); }
      C.git(m.project, "worktree", "add", "-q", "-b", branch, cwd, base);
      const linkedNodeModules = C.linkNodeModules(m.project, cwd);
      C.setMeta(task_id, { round, base, branch, cwd, target: C.currentBranch(m.project), linkedNodeModules, stopReason: null, stallReported: null, budgetReported: null, started: C.now(), progress: `round ${round}`, review: null });
      if (m.files?.length) C.claim(task_id, m.files);
      fs.rmSync(path.join(C.taskDir(task_id), "done.json"), { force: true });
      C.log("OPUS", task_id, "reply", `reopened (round ${round}): ${message}`);
      C.advancePlan(m.project, m.plan_step, "start");
      const shots = RV.needsShots(m) ? `\n\nVisual task: before done, retake the screenshots (${m.review_states.map((st) => `${RV.SHOTS_DIR}/${RV.slugify(st)}.png`).join(", ")}) and pass them as \`artifacts\`${RV.isVisual(m) ? "; a reviewer checks them again" : ""}.` : "";
      C.runBuilder(task_id, `FOREMAN TASK ${task_id} — round ${round}. Your earlier work is merged. You are now in a fresh worktree at ${cwd}, on the latest code.\n\n${message}${shots}\n\nCall \`done\` when finished.`);
      return ok(`Reopened ${task_id} as round ${round} in ${cwd}. Call wait_any.`);
    }));

  server.tool("merge", "Merge one or more reviewed tasks into the branch checked out at their project path (the folder you delegated from; a linked git worktree is its own project), in the order given, removing their worktrees. With test_cmd, runs it after each merge and stops at the first failure. Starts any queued tasks that were waiting on these.",
    { task_ids: z.array(z.string()).min(1), test_cmd: z.string().optional().describe("Project test command to run after each merge"),
      squash: z.boolean().default(false).describe("One commit per task, titled with the task title, instead of the branch commit plus a merge commit") },
    wrap(async ({ task_ids, test_cmd, squash }) => { task_ids.forEach(ownOnly); return ok(await ops.merge({ taskIds: task_ids, squash, testCmd: test_cmd, by: "OPUS" })); }));

  server.tool("discard", "Throw away a task: stop it, delete its worktree and branch.",
    { task_id: z.string() },
    wrap(async ({ task_id }) => { ownOnly(task_id); return ok(await ops.discard({ task: task_id, by: "OPUS" })); }));

  server.tool("stop", "Stop a running builder but keep its work (you can reply later to continue).",
    { task_id: z.string() },
    wrap(async ({ task_id }) => { ownOnly(task_id); return ok(await ops.stop({ task: task_id, by: "OPUS" })); }));
}

// ───────────────────────── builder face (OpenCode) ─────────────────────────
function builder() {
  const ASK_WAIT_MS = 240_000;      // per tool call, below MCP client timeouts
  const ASK_GIVE_UP_MS = 20 * 60_000;

  const withNotes = (task_id, text) => { const n = C.takeNotes(task_id, ["note"]); return ok(n ? `${text}\n\n${n}` : text); };

  async function waitAnswer(task_id, qid) {
    const f = path.join(C.taskDir(task_id), "answers", `${qid}.json`);
    const q = C.readJSON(path.join(C.taskDir(task_id), "questions", `${qid}.json`));
    const end = Date.now() + ASK_WAIT_MS;
    while (Date.now() < end) {
      const a = C.readJSON(f);
      if (a) return withNotes(task_id, `ARCHITECT ANSWER: ${a.text}`);
      await C.sleep(1000);
    }
    if (Date.now() - Date.parse(q.t) > ASK_GIVE_UP_MS) {
      const m = C.meta(task_id); C.setMeta(task_id, { defaults: [...(m.defaults || []), `${q.question} → ${q.my_default}`] });
      ops.clearWaiting(task_id, "no answer in 20 min: using its default");
      C.log(task_id, "OPUS", "default", `No answer in 20 min, using default: ${q.my_default}`, { qid });
      return ok(`No answer after 20 minutes. Use your default (${q.my_default}) and mention it in done().`);
    }
    return ok(`NO_ANSWER_YET. Call wait_answer(task_id="${task_id}", question_id="${qid}") to keep waiting. Do not guess.`);
  }

  server.tool("ask_architect",
    "Ask the architect (Opus) a design question and wait for the answer. Use only for decisions the rules say you must not make alone. Always give options and your default.",
    { task_id: z.string(), question: z.string(), options: z.array(z.string()).default([]), my_default: z.string() },
    wrap(async ({ task_id, question, options, my_default }) => {
      need(task_id);
      const qid = "q" + crypto.randomBytes(3).toString("hex");
      const dir = path.join(C.taskDir(task_id), "questions"); fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(C.taskDir(task_id), "answers"), { recursive: true });
      C.writeJSON(path.join(dir, `${qid}.json`), { question, options, my_default, t: C.now() });
      C.inbox(task_id, "question", { qid, question, options, my_default });
      C.log(task_id, "OPUS", "question", `${question}\noptions: ${options.join(" | ")}\ndefault: ${my_default}`, { qid });
      C.setMeta(task_id, { progress: `${ops.WAITING_LABEL}${question.slice(0, 80)}` });
      return waitAnswer(task_id, qid);
    }));

  server.tool("wait_answer", "Keep waiting for an answer to an earlier ask_architect question.",
    { task_id: z.string(), question_id: z.string() },
    wrap(async ({ task_id, question_id }) => waitAnswer(task_id, question_id)));

  server.tool("report_progress", "Post a one-line progress note (shown to the architect and the user).",
    { task_id: z.string(), step: z.string() },
    wrap(async ({ task_id, step }) => { need(task_id); C.setMeta(task_id, { progress: step, progressAt: C.now() }); C.log(task_id, "OPUS", "progress", step); return withNotes(task_id, "noted"); }));

  server.tool("claim_files", "Claim files before editing ones not in your task's list. Fails if another builder owns them; then ask the architect.",
    { task_id: z.string(), paths: z.array(z.string()) },
    wrap(async ({ task_id, paths }) => {
      need(task_id); const c = C.claim(task_id, paths);
      if (c.length) return fail(`Not yours: ${c.join(", ")}. Do not edit these. Ask the architect.`);
      C.log(task_id, "OPUS", "claim", paths.join(", ")); return withNotes(task_id, "Claimed.");
    }));

  server.tool("done", "Finish the task. Call once, last, after the acceptance test passes (or explain why it does not).",
    { task_id: z.string(), summary: z.string().describe("What you did, files changed, test result"),
      risks: z.union([z.string(), z.array(z.string())]).default("").describe("One string, or a list of short strings; empty when there are none"),
      artifacts: z.array(z.string()).default([]).describe("Files you produced that need a look rather than a read: renders, screenshots, images, generated reports (paths relative to your folder)") },
    wrap(async ({ task_id, summary, risks: rawRisks, artifacts }) => {
      const m = need(task_id);
      const risks = Array.isArray(rawRisks) ? rawRisks.filter(Boolean).join("; ") : rawRisks;
      // A template line sent as-is ("<ordered list of ...>", "placeholder")
      // would reach the planner as the real report: make the builder resend.
      const filler = doneFiller(summary) || doneFiller(risks);
      if (filler) return fail(`Not recorded: "${filler}" looks like template text, not your report. Call done again with the real summary and risks (risks may be "" when there are none).`);
      C.writeJSON(path.join(C.taskDir(task_id), "done.json"), { summary, risks, artifacts, t: C.now() });
      // A critic's verdict and a visual task's done go to the review loop
      // (src/review.js), which sends the planner one event when it ends.
      if (m.mode === "critic") {
        C.log(task_id, "FOREMAN", "verdict", summary.slice(0, 2000), { parent: m.parent });
        C.setMeta(task_id, { progress: "verdict given" });
        return ok("Verdict recorded. Stop now; do not do more work.");
      }
      if (RV.reviewPending(m)) {
        C.log(task_id, "FOREMAN", "done", `${summary}${risks ? `\nrisks: ${risks}` : ""}`, { review: true });
        C.setMeta(task_id, { progress: "done, waiting for visual review" });
        return ok("Recorded. Foreman checks your screenshots and a reviewer looks at them; you may get review notes back in this session. Stop now; do not do more work.");
      }
      C.inbox(task_id, "done", { summary, risks, artifacts, defaults: m.defaults || [] });
      C.log(task_id, "OPUS", "done", `${summary}${risks ? `\nrisks: ${risks}` : ""}`);
      C.setMeta(task_id, { progress: "done" });
      return ok("Recorded. Stop now; do not do more work.");
    }));
}
