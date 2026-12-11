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
import * as O from "./owner.js";
import * as S from "./sessions.js";
import * as RT from "./retro.js";
import { reviewingLabel, openQuestions, openQuestionsText, waitingLine, eventsText, mayTake,
  claimEvents, releaseClaims, dropClaims, recoverStaleClaims } from "./events.js";

const role = process.argv[2] || "planner";
const server = new McpServer({ name: `foreman-${role}`, version: "0.1.0" });
const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
// `extra` is the SDK's request context; extra.signal aborts when the client cancels.
const wrap = (fn) => async (a, extra) => { try { return await fn(a, extra); } catch (e) { return fail(String(e.message || e)); } };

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

// wait_any's text helpers live in src/events.js, shared with src/watch.js.
export { reviewingLabel, openQuestions, openQuestionsText, waitingLine } from "./events.js";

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

// delegate_batch's checks on the keys, before any task is created: keys are
// unique, no key is an existing task id (an `after` entry would be ambiguous),
// and `after` has no cycle among the batch's keys. Returns { tasks } in an
// order where every task comes after the batch tasks it waits on, or { error }.
export function batchOrder(tasks, exists = (id) => Boolean(C.meta(id))) {
  const seen = new Set(); const dup = new Set();
  for (const t of tasks) (seen.has(t.key) ? dup : seen).add(t.key);
  if (dup.size) return { error: `Duplicate key${dup.size > 1 ? "s" : ""}: ${[...dup].join(", ")}. Give every task its own key.` };
  const taken = tasks.map((t) => t.key).filter(exists);
  if (taken.length) return { error: `Key${taken.length > 1 ? "s" : ""} ${taken.join(", ")} already name${taken.length > 1 ? "" : "s"} an existing task. Pick other keys.` };
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const deps = (t) => [...new Set((t.after || []).filter((a) => byKey.has(a)))];
  const out = []; const done = new Set();
  const left = [...tasks];
  while (left.length) {
    // The first task (in the order given) whose batch dependencies are placed.
    const i = left.findIndex((t) => deps(t).every((a) => done.has(a)));
    if (i < 0) {
      // Every task left waits on another one left: walk the waits until a key repeats.
      const walk = []; let k = left[0].key;
      while (!walk.includes(k)) { walk.push(k); k = deps(byKey.get(k)).find((a) => !done.has(a)); }
      const cycle = [...walk.slice(walk.indexOf(k)), k];
      return { error: `Dependency cycle in batch: ${cycle.join(" → ")}.` };
    }
    const [t] = left.splice(i, 1);
    out.push(t); done.add(t.key);
  }
  return { tasks: out };
}

// While this session's foreman plugin watches the project, it wakes Opus with
// events: telling Opus to call wait_any would make it race the plugin. The
// owner's claim covers every id of its Claude Code process (owner.js aliases),
// so an MCP server that kept its id across /clear still matches.
export function pluginWakes(proj, session = C.plannerSession()) {
  try { return Boolean(session && O.ownerFresh(proj) && O.ownerCovers(O.readOwner(proj), session)); }
  catch { return false; }
}

// What a delegate/reply/reopen result tells the planner to do next. Subagents
// share their main session's MCP server and session id, so this server cannot
// tell them apart: with the plugin on, the text names both cases. The plugin
// wakes only the main session and leaves a subagent's tasks to its wait_any.
export function nextStepText(wakes, text = "Call wait_any.") {
  if (!wakes) return text;
  return "The foreman plugin will wake you; end your turn. (A subagent is never woken by the plugin: if you are one, call wait_any instead.)";
}

// ───────────────────────── planner face (Claude Code) ─────────────────────────
function planner() {
  // Inbox claims left by a reader that died go back to the inbox.
  try { recoverStaleClaims(); } catch {}
  // This session is alive while this server runs: other planners leave its
  // events alone (sessions.js, events.js mayTake).
  S.keepAlive(C.plannerSession());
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
    command_max_s: z.number().int().min(C.COMMAND_MAX_S_MIN).max(C.COMMAND_MAX_S_MAX).optional().describe("Longest a single builder shell command may run before foreman kills it (default 150). Raise it for projects whose full build or test run takes longer (Swift/Xcode, big monorepos)."),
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
  const cost = (t, ev = C.events(t.id)) => C.costText(ev, C.taskRoute(t));
  function startedReport(ids) {
    C.scheduleQueue();
    return ids.map((id) => { const m = C.meta(id);
      return `${id}  ${m.state === "running" ? "started" : "queued — " + (m.waiting || "")}  ${m.title}`; }).join("\n");
  }
  const nextStep = (proj, text = "Call wait_any.") => nextStepText(pluginWakes(proj), text);
  // A dependency that does not exist or will never be merged would leave the
  // task queued forever. "" when it is fine.
  const deadDependency = (id) => {
    const m = C.meta(id);
    if (!m) return `unknown dependency "${id}"`;
    if (["discarded", "failed"].includes(m.state)) return `dependency "${id}" is ${m.state} and will never be merged`;
    const behind = m.state === "queued" ? C.deadDependency(m) : null;
    if (behind) return `dependency "${id}" waits on ${behind.id}, which is ${behind.state}, so it will never be merged`;
    return "";
  };
  // The git range that holds a task's changes: { range, merged } or { note }
  // when there is none. A merged task's branch is deleted, but its merge
  // commit (a --no-ff merge or one squash commit) holds the same diff.
  const diffRange = (m) => {
    if (m.mode === "scout") return { note: "Scout tasks have no diff." };
    if (m.state === "merged" && m.mergeCommit) return { range: `${m.mergeCommit}^1..${m.mergeCommit}`, merged: true };
    if (m.state === "merged") return { note: "Merged, but no merge commit was recorded, so there is no diff to show." };
    if (!m.branch || !m.base) return { note: "Not started yet: no branch, so no diff." };
    return { range: `${m.base}..${m.branch}`, merged: false };
  };

  server.tool("delegate",
    "Hand one task to a builder. mode=build runs in its own git worktree + branch; mode=scout is read-only in the main checkout (use it to have code read and summarised instead of reading it yourself). Starts at once, or queues if its files are taken by a running builder or depends_on tasks are not merged yet. Then wait for events (wait_any, unless the foreman plugin wakes you).",
    { ...taskShape,
      depends_on: z.array(z.string()).default([]).describe("Task ids that must be merged (build) or done (scout) first. A wiring/ui/visual_review task may depend on interface or other tasks; on logic, render or ui tasks only with needs_merged: true"),
      project: z.string().optional().describe("Repo path; defaults to the current project") },
    wrap(async ({ depends_on, project, ...t }) => {
      const proj = root(project);
      const dead = depends_on.map(deadDependency).filter(Boolean);
      if (dead.length) return fail(`Not created. ${dead.map((d) => d[0].toUpperCase() + d.slice(1)).join("; ")}.`);
      const refused = C.wiringGuard(t, depends_on.map(C.meta));
      if (refused) return fail(`Not created. ${refused}`);
      const warns = warnText([placeholderWarning(`task "${t.title}" spec`, t.spec)]);
      const id = queueOne(t, proj, depends_on);
      const dirty = C.git(proj, "status", "--porcelain") ? "\nNote: the project checkout has uncommitted changes; builders work from its last commit and do not see them." : "";
      return ok(startedReport([id]) + dirty + "\n" + nextStep(proj, "Call wait_any to get questions and results.") + warns);
    }));

  server.tool("delegate_batch",
    "Hand several tasks to builders in one call. Give each task a short `key`; `after` lists keys (from this batch) or task ids that must be merged first. Foreman starts every task it can now (no limit on parallel builders; tasks whose files overlap a running builder wait) and starts the rest automatically as their dependencies are merged and files free up.",
    { tasks: z.array(z.object({ ...taskShape, key: z.string(), after: z.array(z.string()).default([]).describe("Keys from this batch or task ids that must be merged first. Same rule as depends_on: a wiring/ui/visual_review task may wait on interface or other tasks, on logic, render or ui tasks only with needs_merged: true") })).min(1),
      common_spec: z.string().optional().describe("Text shared by every task in this batch (rules, context, style). Put before each task's own spec."),
      command_max_s: z.number().int().min(C.COMMAND_MAX_S_MIN).max(C.COMMAND_MAX_S_MAX).optional().describe("Longest a single builder shell command may run before foreman kills it (default 150). Raise it for projects whose full build or test run takes longer (Swift/Xcode, big monorepos). Default for every task in this batch that does not set its own command_max_s."),
      project: z.string().optional() },
    wrap(async ({ tasks, common_spec, project, command_max_s }) => {
      const proj = root(project); const keyToId = {}; const ids = [];
      const warns = warnText([
        ...(common_spec ? [placeholderWarning("common_spec", common_spec)] : []),
        ...tasks.map((t) => placeholderWarning(`task ${t.key} spec`, t.spec)),
      ]);
      if (common_spec) tasks = tasks.map((t) => ({ ...t, spec: `${common_spec.trim()}\n\n--- THIS TASK ---\n${t.spec}` }));
      // The batch-level command_max_s is the default for tasks without their own.
      if (command_max_s !== undefined) tasks = tasks.map((t) => ({ ...t, command_max_s: t.command_max_s ?? command_max_s }));
      // Every check runs on the whole batch before anything is created, so a
      // refused batch leaves no half-created tasks behind.
      const order = batchOrder(tasks);
      if (order.error) return fail(`Batch refused; no task was created. ${order.error}`);
      const keys = new Set(tasks.map((t) => t.key));
      for (const t of tasks) for (const a of t.after) {
        if (keys.has(a)) continue;
        const dead = deadDependency(a);
        if (dead) return fail(`Batch refused; no task was created. Task ${t.key}: ${dead}`);
      }
      // The wiring guard too, so the planner can fix every offender and resend the batch once.
      const byKey = new Map(tasks.map((t) => [t.key, t]));
      const refused = tasks.map((t) => C.wiringGuard(t, t.after.map((a) => byKey.get(a) || C.meta(a)))).filter(Boolean);
      if (refused.length) return fail(`Batch refused; no task was created. Fix ${refused.length === 1 ? "this task" : `these ${refused.length} tasks`} and send the whole batch again:\n${refused.map((r) => `- ${r}`).join("\n")}`);
      // Create in dependency order so ids exist before dependants.
      for (const { key, after, ...t } of order.tasks) {
        const id = queueOne(t, proj, after.map((a) => keyToId[a] || a));
        keyToId[key] = id; ids.push(id);
      }
      const dirty = C.git(proj, "status", "--porcelain") ? "\nNote: the project checkout has uncommitted changes; builders do not see them." : "";
      return ok(`key → task\n${Object.entries(keyToId).map(([k, v]) => `${k} → ${v}`).join("\n")}\n\n${startedReport(ids)}${dirty}\n${nextStep(proj)}${warns}`);
    }));

  server.tool("plan",
    "Set or replace the project plan shown on the user's dashboard. Steps are the user-level checklist (features/milestones), not builder tasks. Call at the start of work and when the plan changes.",
    { goal: z.string(), steps: z.array(z.object({ id: z.string(), title: z.string(),
        status: z.enum(["todo", "doing", "done", "blocked", "dropped"]).default("todo"), note: z.string().optional() })),
      project: z.string().optional() },
    wrap(async ({ goal, steps, project }) => {
      const proj = root(project); RT.savePlan(proj, { goal, steps });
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
      if (!plan || !Array.isArray(plan.steps)) return fail("No plan yet. Call plan first.");
      const st = plan.steps.find((s) => s.id === id); if (!st) return fail(`No step ${id}.`);
      st.status = status; if (note !== undefined) st.note = note;
      C.writePlan(proj, plan); C.log("OPUS", "PLAN", "plan_step", `${id} → ${status}${note ? `: ${note}` : ""}`, { project: proj });
      return ok(`Updated.${RT.retroPrompt(proj)}`);
    }));

  server.tool("board", "One compact overview of the current project: plan, every open task (running, queued with reason, waiting on you, done awaiting review), and builder cost.",
    { project: z.string().optional() },
    wrap(async ({ project }) => {
      C.sweepExits(); const proj = root(project); const plan = C.readPlan(proj);
      const all = C.allTasks().filter((t) => project ? real(t.project) === real(proj) : mine(t.id));
      const ts = all.filter((t) => !["merged", "discarded"].includes(t.state));
      const sum = { cost: 0, api: 0 };
      for (const t of all) {
        const own = C.events(t.id);
        // Visual-review critic runs count to their task, each priced at its own route.
        const c = C.runsCost([{ route: C.taskRoute(t), cost: own.cost, tokens: own.tokens }, ...RV.criticRuns(t)]);
        sum.cost += c.cost;
        // Only $0 runs count towards the API-price estimate.
        sum.api += c.api;
      }
      const planTxt = plan ? `PLAN: ${plan.goal}\n${plan.steps.map((s) => `  [${s.status}] ${s.id}: ${s.title}${s.note ? ` — ${s.note}` : ""}`).join("\n")}` : "PLAN: (none — call plan)";
      const taskTxt = ts.map((t) => `  ${t.id} ${t.state.padEnd(8)}${t.kind && t.kind !== "other" ? ` [${t.kind}]` : ""} ${t.title}${t.state === "queued" ? ` — ${t.waiting}` : t.state === "reviewing" ? ` — ${reviewingLabel(t)}` : ` — ${t.progress || ""}`}`).join("\n") || "  (none)";
      const apiNote = sum.api > 0 ? ` (+ API-price estimate for $0 runs ≈$${sum.api.toFixed(4)})` : "";
      return ok(`${planTxt}\n\n${R.rulesSummary(proj)}\n\nTASKS:\n${taskTxt}\n\nBuilder cost for this project: $${sum.cost.toFixed(4)}${apiNote}`);
    }));

  server.tool("wait_any",
    "Block until a builder needs you: a question, a finished task, a stopped builder, or a STALLED builder (no new step for 5 min). Returns all waiting events. Keep timeout_s at 120-180: interactive clients move longer calls to the background. On timeout it returns each builder's progress; call it again.",
    { timeout_s: z.number().default(150) },
    wrap(async ({ timeout_s }, extra) => {
      const end = Date.now() + timeout_s * 1000;
      // A cancelled call must stop here: a loop left running would take events
      // and send them to a request nobody reads any more.
      const cancelled = () => Boolean(extra?.signal?.aborted);
      const takes = (e, file) => mayTake(e, C.meta(e.task), C.plannerSession(),
        { isOwner: mine(e.task), root: plannerRoot(), anyPlanner: true, file });
      while (true) {
        if (cancelled()) return ok("Cancelled.");
        C.sweepExits();
        const files = fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(C.INBOX, f))
          .filter((file) => { const e = C.readJSON(file, null); return !e || takes(e, file); });
        const active = C.allTasks().filter((t) => ["running", "queued", "reviewing"].includes(t.state) && mine(t.id));
        // A queued task whose dependency failed or was discarded will not start by itself.
        const blocked = active.filter((t) => t.state === "queued" && t.depBlocked === true);
        const running = active.filter((t) => !blocked.includes(t));
        const open = openQuestions(running.filter((t) => t.state === "running"));
        if (files.length) {
          // Claim the files first: the plugin's watcher, or another call, may read them too.
          const claims = claimEvents(files);
          const evs = claims.map((c) => c.e).filter(Boolean);
          if (evs.length) {
            let text;
            try { text = eventsText(evs, open); } catch (e) { releaseClaims(claims); throw e; }
            if (cancelled()) { releaseClaims(claims); return ok("Cancelled."); }
            dropClaims(claims);
            return ok(text);
          }
          dropClaims(claims); // only unreadable files: clear them, as before
        }
        if (!running.length) {
          if (!blocked.length) return ok("No builders running and no events.");
          return ok(`No builders running and no events. Blocked, and will not start until you act: ${blocked.map((t) => `${t.id} (${t.title}, ${t.waiting || "a dependency failed or was discarded"})`).join("; ")}.`);
        }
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

  server.tool("ask_user",
    "Pass an open builder question to the user as a product question: the foreman plugin shows them an answer card, their answer goes straight to the builder, and you get a [foreman] message with it. Use it for product decisions (what the user wants), not technical ones. Works only while the foreman plugin watches this project; otherwise it tells you to ask the user yourself.",
    { task_id: z.string(), question_id: z.string(),
      context: z.string().describe("One or two plain sentences for the user: what the builder is doing and why this choice matters"),
      choices: z.array(z.string()).optional().describe("Answers the user can pick; default: the builder's options") },
    wrap(async ({ task_id, question_id, context, choices }) => {
      const m = need(task_id); ownOnly(task_id);
      if (!/^[\w-]+$/.test(question_id)) return fail(`No question ${question_id} on task ${task_id}.`);
      const qFile = path.join(C.taskDir(task_id), "questions", `${question_id}.json`);
      const q = C.readJSON(qFile, null);
      if (!q) return fail(`No question ${question_id} on task ${task_id}.`);
      if (fs.existsSync(path.join(C.taskDir(task_id), "answers", `${question_id}.json`))) return fail(`Question ${question_id} on ${task_id} is already answered.`);
      const owner = O.readOwner(m.project);
      if (!O.ownerFresh(m.project) || (m.plannerSession && !O.ownerCovers(owner, m.plannerSession))) {
        return fail(`Not passed on: no foreman plugin is watching this project, so the user would not see a card. Ask the user yourself with your own question dialog, then send their reply with answer(task_id="${task_id}", question_id="${question_id}", text=...).`);
      }
      C.writeJSON(qFile, { ...q, forUser: true, context, ...(choices?.length ? { choices } : {}), forUserAt: C.now() });
      C.log("OPUS", task_id, "ask_user", `${q.question}\ncontext: ${context}${choices?.length ? `\nchoices: ${choices.join(" | ")}` : ""}`, { qid: question_id });
      return ok(`Passed ${question_id} to the user as an answer card. Their answer goes straight to the builder and you get a [foreman] message with it. Carry on with other work; do not answer it yourself.`);
    }));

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

  server.tool("result", "Review a finished task: builder summary, risks, diff stat and files touched. It does not run the task's test_cmd (merge runs it after merging); pass run_tests: true to run it now in the worktree. A run is saved per commit, so asking again for an unchanged worktree is instant.",
    { task_id: z.string(), run_tests: z.boolean().default(false).describe("Run the task's test_cmd in its worktree now (or reuse the saved run for the same commit)") },
    wrap(async ({ task_id, run_tests }) => {
      C.sweepExits(); const m = need(task_id);
      const done = C.readJSON(path.join(C.taskDir(task_id), "done.json"), {});
      const ev = C.events(task_id);
      let out = `${otherLabel(task_id)}${m.id} ${m.title} [${m.state}] cost ${cost(m, ev)}\nSummary: ${done.summary || ev.lastText.slice(0, 1500) || "-"}\nRisks: ${done.risks || "-"}\n`;
      const queuedNotes = C.peekNotes(task_id);
      if (queuedNotes.length) out += `Queued note(s) not yet sent to the builder: ${queuedNotes.map((x) => x.text).join("\n\n").slice(0, 200)}. They go out with reply().\n`;
      if (m.mode === "scout") return ok(out + `\nFull answer:\n${C.clip(done.summary || ev.lastText, 8000)}`);
      const range = diffRange(m);
      if (range.note) return ok(out + `\n${range.note}`);
      if (!range.merged && m.cwd) { // no cwd: git would run in this process's folder
        try { C.commitWorktree(task_id); }
        catch (e) { out += `foreman could not commit the worktree: ${String(e.message || e).slice(0, 500)}\n`; }
      }
      // The builder's summary was written before foreman committed its work
      // (on exit or just now), so it may call the changes uncommitted.
      const commits = C.foremanCommits(m);
      if (commits.length) out += `foreman committed the worktree as ${commits.join(", ")} (after the builder's summary, which may call these changes uncommitted)\n`;
      const hooks = C.hookFailureNote(C.meta(task_id));
      if (hooks) out += `${hooks}\n`;
      out += range.merged ? `Merged as ${String(m.mergeCommit).slice(0, 7)}; its worktree and branch are gone.\n` : `Worktree: ${m.cwd}  (branch ${m.branch})\n`;
      if (done.artifacts?.length) {
        const where = (a) => (m.cwd ? path.resolve(m.cwd, String(a)) : String(a));
        out += `Artifacts (open these to check visual output):\n${done.artifacts.map((a) => `  ${where(a)}${fs.existsSync(where(a)) ? "" : "  (missing)"}`).join("\n")}\n`;
      }
      const review = RV.reviewText(m);
      if (review) {
        out += `${review}${m.review?.critics?.length ? `\nCritic runs: ${m.review.critics.length}, cost ${C.runsCostText(RV.criticRuns(m))}` : ""}\n`;
      }
      out += `\nDiff stat:\n${C.git(m.project, "diff", "--stat", range.range) || "(no changes)"}\n`;
      const extra = range.merged ? [] : C.unlistedFiles(m);
      if (extra.length && m.files?.length) out += `Touched files outside its list: ${extra.join(", ")}\n`;
      if (m.test_cmd && range.merged) {
        out += `\nTest \`${m.test_cmd}\`: not run, the task is merged and its worktree is gone. Run it in ${m.project} if you need it.`;
      } else if (m.test_cmd && !run_tests) {
        const saved = C.meta(task_id)?.testRun;
        out += `\nTest \`${m.test_cmd}\`: not run here; merge runs it after merging.${saved ? ` Last run (${saved.at}, commit ${String(saved.commit).slice(0, 7)}): ${String(saved.output).split("\n")[0]}.` : ""} Pass run_tests: true to run it now.`;
      } else if (m.test_cmd) {
        // One run per commit: the same worktree commit and command reuse the saved output.
        let head = null; try { head = C.git(m.cwd, "rev-parse", "HEAD"); } catch {}
        const saved = C.meta(task_id)?.testRun;
        let t;
        if (head && saved && saved.commit === head && saved.cmd === m.test_cmd) t = `${saved.output}\n(saved run from ${saved.at}, same commit ${head.slice(0, 7)}; nothing changed since)`;
        else {
          try { t = "PASS\n" + execSync(m.test_cmd, { cwd: m.cwd, encoding: "utf8", stdio: "pipe", timeout: 300000 }); }
          catch (e) { t = `FAIL (exit ${e.status})\n${e.stdout || ""}${e.stderr || ""}`; }
          if (head) C.setMeta(task_id, { testRun: { commit: head, cmd: m.test_cmd, at: C.now(), output: C.clip(t, 2500) } });
        }
        out += `\nTest \`${m.test_cmd}\`: ${C.clip(t, 2500)}`;
      }
      return ok(out);
    }));

  server.tool("diff", "Show the task's diff (whole or one file). Prefer one file at a time to save tokens.",
    { task_id: z.string(), path: z.string().optional() },
    wrap(async ({ task_id, path: p }) => {
      const m = need(task_id);
      const range = diffRange(m);
      if (range.note) return ok(otherLabel(task_id) + range.note);
      let note = "";
      if (!range.merged && m.cwd) { // no cwd: git would run in this process's folder
        try { C.commitWorktree(task_id); }
        catch (e) { note = `foreman could not commit the worktree, so uncommitted changes are not shown: ${String(e.message || e).slice(0, 500)}\n`; }
      }
      const args = ["diff", range.range]; if (p) args.push("--", p);
      return ok(otherLabel(task_id) + note + C.clip(C.git(m.project, ...args) || "(no changes)", 12000));
    }));

  server.tool("reply", "Send a follow-up instruction to a builder in its same session (review fixes, next step). If the builder is still running (for example it just sent DONE and is closing), the message is queued and delivered the moment its run ends. Restarts a stopped builder.",
    { task_id: z.string(), message: z.string() },
    wrap(async ({ task_id, message }) => {
      ownOnly(task_id);
      const text = await ops.reply({ task: task_id, text: message, by: "OPUS" });
      // ops ends a restart with "Call wait_any."; the plugin may wake Opus instead.
      if (!/Call wait_any\.$/.test(text)) return ok(text);
      return ok(text.replace(/Call wait_any\.$/, nextStep(C.meta(task_id)?.project || root())));
    }));

  server.tool("note", "Tell a RUNNING builder something now, without stopping it (a bug you found in its scope, a changed requirement). It reaches the builder before its next model call. For a stopped or finished builder use reply().",
    { task_id: z.string(), text: z.string() },
    wrap(async ({ task_id, text }) => { ownOnly(task_id); return ok(await ops.note({ task: task_id, text, by: "OPUS" })); }));

  server.tool("move_files", "Move ownership of files from one open build task to another (scope changed mid-flight). Updates both file lists and claims and tells both builders.",
    { files: z.array(z.string()).min(1), from_task: z.string(), to_task: z.string(), note: z.string().optional().describe("Extra text for both builders, appended to the move notice") },
    wrap(async ({ files, from_task, to_task, note }) => {
      ownOnly(from_task);
      ownOnly(to_task);
      return ok(await ops.moveFiles({ files, fromTask: from_task, toTask: to_task, note, by: "OPUS" }));
    }));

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
      C.setMeta(task_id, { round, base, branch, cwd, target: C.currentBranch(m.project), linkedNodeModules, stopReason: null, stallReported: null, budgetReported: null, started: C.now(), progress: `round ${round}`, review: null, ...(C.plannerSession() ? { plannerSession: C.plannerSession() } : {}) });
      if (m.files?.length) C.claim(task_id, m.files);
      fs.rmSync(path.join(C.taskDir(task_id), "done.json"), { force: true });
      C.log("OPUS", task_id, "reply", `reopened (round ${round}): ${message}`);
      C.advancePlan(m.project, m.plan_step, "start");
      const shots = RV.needsShots(m) ? `\n\nVisual task: before done, retake the screenshots (${m.review_states.map((st) => `${RV.SHOTS_DIR}/${RV.slugify(st)}.png`).join(", ")}) and pass them as \`artifacts\`${RV.isVisual(m) ? "; a reviewer checks them again" : ""}.` : "";
      C.runBuilder(task_id, `FOREMAN TASK ${task_id} — round ${round}. Your earlier work is merged. You are now in a fresh worktree at ${cwd}, on the latest code.\n\n${message}${shots}\n\nCall \`done\` when finished.`);
      return ok(`Reopened ${task_id} as round ${round} in ${cwd}. ${nextStep(m.project)}`);
    }));

  server.tool("merge", "Merge one or more reviewed tasks into the branch checked out at their project path (the folder you delegated from; a linked git worktree is its own project), in the order given, removing their worktrees. With test_cmd, runs it after each merge and stops at the first failure. Starts any queued tasks that were waiting on these.",
    { task_ids: z.array(z.string()).min(1), test_cmd: z.string().optional().describe("Project test command to run after each merge"),
      squash: z.boolean().default(false).describe("One commit per task, titled with the task title, instead of the branch commit plus a merge commit") },
    wrap(async ({ task_ids, test_cmd, squash }) => {
      task_ids.forEach(ownOnly);
      const text = await ops.merge({ taskIds: task_ids, squash, testCmd: test_cmd, by: "OPUS" });
      return ok(`${text}${RT.retroPrompt(C.meta(task_ids[0])?.project)}`);
    }));

  server.tool("retro", "Save your review of a finished foreman project (asked for once, when every plan step is done and every builder task is merged): a few honest, specific sentences on each topic. Saved to ~/.foreman/reviews/.",
    { builders: z.string().describe("Builder behaviour: did they loop? Quality and speed? Major complaints?"),
      foreman: z.string().describe("Friction in foreman itself: delegating, managing builders, setting rules and specs"),
      all_opus: z.string().describe("Hypothetical: how much faster or better Opus alone would have done it; time and cost saved or lost because of foreman, with numbers"),
      project: z.string().optional() },
    wrap(async ({ builders, foreman, all_opus, project }) => {
      const file = RT.writeRetro(root(project), { builders, foreman, all_opus }, C.plannerSession());
      return ok(`Review saved to ${file}. Thank you; now report to the user.`);
    }));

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
    need(task_id);
    const f = path.join(C.taskDir(task_id), "answers", `${qid}.json`);
    const q = /^[\w-]+$/.test(qid) ? C.readJSON(path.join(C.taskDir(task_id), "questions", `${qid}.json`)) : null;
    if (!q || typeof q !== "object") return fail(`No question ${qid} on task ${task_id}. Ask it with ask_architect first.`);
    // Wait at most one call's worth, and never past the 20-minute give-up.
    const asked = Date.parse(q.t);
    const giveUpAt = (Number.isFinite(asked) ? asked : Date.now()) + ASK_GIVE_UP_MS;
    const end = Math.min(Date.now() + ASK_WAIT_MS, giveUpAt);
    for (let first = true; first || Date.now() < end; first = false) {
      const a = C.readJSON(f);
      if (a) return withNotes(task_id, `ARCHITECT ANSWER: ${a.text}`);
      if (Date.now() >= end) break;
      await C.sleep(1000);
    }
    if (Date.now() >= giveUpAt) {
      // Close the question with an auto answer, so the planner's lists and the
      // plugin's card stop showing it. A real answer that arrived first wins.
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, JSON.stringify({ text: "no answer in 20 min: default used", by: "FOREMAN", auto: true, t: C.now() }), { flag: "wx" });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        const a = C.readJSON(f);
        if (a && !a.auto) return withNotes(task_id, `ARCHITECT ANSWER: ${a.text}`);
      }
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
