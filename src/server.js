#!/usr/bin/env node
// foreman-mcp: bridge between a planner (Claude Code / Opus) and builders
// (OpenCode / DeepSeek). Run as `foreman-mcp planner` or `foreman-mcp builder`.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as C from "./core.js";

const role = process.argv[2] || "planner";
const server = new McpServer({ name: `foreman-${role}`, version: "0.1.0" });
const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
const need = (id) => { const m = C.meta(id); if (!m) throw new Error(`unknown task ${id}`); return m; };
const wrap = (fn) => async (a) => { try { return await fn(a); } catch (e) { return fail(String(e.message || e)); } };

if (role === "planner") planner(); else builder();
await server.connect(new StdioServerTransport());

// ───────────────────────── planner face (Claude Code) ─────────────────────────
function planner() {
  const root = (p) => C.repoRoot(p || process.cwd());
  // Catch specs that still hold a template marker the architect meant to expand.
  const PLACEHOLDER = /@[A-Z][A-Z0-9_]{2,}@|\{\{\s*[\w.-]+\s*\}\}|<<[A-Z][A-Z0-9_]{2,}>>|\$\{[A-Z][A-Z0-9_]{2,}\}/;
  function checkSpec(label, spec) {
    const m = spec.match(PLACEHOLDER);
    if (m) throw new Error(`${label}: the spec still contains the placeholder "${m[0]}". Expand it (or put shared text in common_spec) and send again. Nothing was started.`);
  }

  const taskShape = {
    title: z.string().describe("Short task name"),
    spec: z.string().describe("Full spec: goal, context, interfaces, acceptance checks. The builder sees only this. To show it a picture (mock-up, reference, bug screenshot), give the absolute image path here: builders open images with their read tool and see them."),
    files: z.array(z.string()).default([]).describe("Files this task owns (repo-relative). Builder must ask before touching others."),
    test_cmd: z.string().optional().describe("Command that proves the task works, run from repo root"),
    mode: z.enum(["build", "scout"]).default("build"),
    plan_step: z.string().optional().describe("Id of the plan step this task belongs to"),
  };
  function queueOne(t, proj, deps) {
    const id = C.createTask({ ...t, project: proj, depends_on: deps });
    return id;
  }
  function startedReport(ids) {
    C.scheduleQueue();
    return ids.map((id) => { const m = C.meta(id);
      return `${id}  ${m.state === "running" ? "started" : "queued — " + (m.waiting || "")}  ${m.title}`; }).join("\n");
  }

  server.tool("delegate",
    "Hand one task to a DeepSeek builder. mode=build runs in its own git worktree + branch; mode=scout is read-only in the main checkout (use it to have code read and summarised instead of reading it yourself). Starts at once, or queues if its files are taken by a running builder or depends_on tasks are not merged yet. Then call wait_any.",
    { ...taskShape,
      depends_on: z.array(z.string()).default([]).describe("Task ids that must be merged (build) or done (scout) first"),
      project: z.string().optional().describe("Repo path; defaults to the current project") },
    wrap(async ({ depends_on, project, ...t }) => {
      const proj = root(project); checkSpec(t.title, t.spec);
      const warn = C.git(proj, "status", "--porcelain") ? "\nNote: main checkout has uncommitted changes; builders work from the last commit and do not see them." : "";
      const id = queueOne(t, proj, depends_on);
      return ok(startedReport([id]) + warn + "\nCall wait_any to get questions and results.");
    }));

  server.tool("delegate_batch",
    "Hand several tasks to builders in one call. Give each task a short `key`; `after` lists keys (from this batch) or task ids that must be merged first. Foreman starts every task it can now (no limit on parallel builders; tasks whose files overlap a running builder wait) and starts the rest automatically as their dependencies are merged and files free up.",
    { tasks: z.array(z.object({ ...taskShape, key: z.string(), after: z.array(z.string()).default([]) })).min(1),
      common_spec: z.string().optional().describe("Text shared by every task in this batch (rules, context, style). Put before each task's own spec."),
      project: z.string().optional() },
    wrap(async ({ tasks, common_spec, project }) => {
      const proj = root(project); const keyToId = {}; const ids = [];
      if (common_spec) checkSpec("common_spec", common_spec);
      for (const t of tasks) checkSpec(`task ${t.key}`, t.spec);
      if (common_spec) tasks = tasks.map((t) => ({ ...t, spec: `${common_spec.trim()}\n\n--- THIS TASK ---\n${t.spec}` }));
      const keys = new Set(tasks.map((t) => t.key));
      for (const t of tasks) for (const a of t.after) if (!keys.has(a) && !C.meta(a)) return fail(`Task ${t.key}: unknown dependency "${a}"`);
      // create in dependency order so ids exist before dependants
      const pending = [...tasks]; let guard = 0;
      while (pending.length && guard++ < 1000) {
        const i = pending.findIndex((t) => t.after.every((a) => keyToId[a] || C.meta(a)));
        if (i < 0) return fail("Dependency cycle in batch.");
        const { key, after, ...t } = pending.splice(i, 1)[0];
        const id = queueOne(t, proj, after.map((a) => keyToId[a] || a));
        keyToId[key] = id; ids.push(id);
      }
      const warn = C.git(proj, "status", "--porcelain") ? "\nNote: main checkout has uncommitted changes; builders do not see them." : "";
      return ok(`key → task\n${Object.entries(keyToId).map(([k, v]) => `${k} → ${v}`).join("\n")}\n\n${startedReport(ids)}${warn}\nCall wait_any.`);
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
      const ts = C.allTasks().filter((t) => t.project === proj && !["merged", "discarded"].includes(t.state));
      const total = C.allTasks().filter((t) => t.project === proj).reduce((n, t) => n + C.events(t.id).cost, 0);
      const planTxt = plan ? `PLAN: ${plan.goal}\n${plan.steps.map((s) => `  [${s.status}] ${s.id}: ${s.title}${s.note ? ` — ${s.note}` : ""}`).join("\n")}` : "PLAN: (none — call plan)";
      const taskTxt = ts.map((t) => `  ${t.id} ${t.state.padEnd(8)} ${t.title}${t.state === "queued" ? ` — ${t.waiting}` : ` — ${t.progress || ""}`}`).join("\n") || "  (none)";
      return ok(`${planTxt}\n\nTASKS:\n${taskTxt}\n\nBuilder cost for this project: $${total.toFixed(4)}`);
    }));

  server.tool("wait_any",
    "Block until a builder needs you: a question, a finished task, a stopped builder, or a STALLED builder (no new step for 5 min). Returns all waiting events. Keep timeout_s at 240-300: longer calls get moved to the background by the harness. On timeout it returns each builder's progress; call it again.",
    { timeout_s: z.number().default(240) },
    wrap(async ({ timeout_s }) => {
      const end = Date.now() + timeout_s * 1000;
      while (true) {
        C.sweepExits();
        const files = fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).sort();
        if (files.length) {
          const evs = files.map((f) => { const e = C.readJSON(path.join(C.INBOX, f)); fs.rmSync(path.join(C.INBOX, f)); return e; });
          return ok(evs.map(fmtEvent).join("\n\n---\n\n"));
        }
        const running = C.allTasks().filter((t) => ["running", "queued"].includes(t.state));
        if (!running.length) return ok("No builders running and no events.");
        if (Date.now() > end) return ok(`No events yet. Still running: ${running.map((t) => `${t.id} (${t.title}, ${t.state === "queued" ? "queued: " + t.waiting : t.progress || "no progress note"})`).join("; ")}. Call wait_any again.`);
        await C.sleep(1500);
      }
    }));

  function fmtEvent(e) {
    const m = C.meta(e.task) || {};
    if (e.kind === "question") return `QUESTION from ${e.task} (${m.title}) — question_id ${e.qid}\n${e.question}\nOptions: ${(e.options || []).join(" | ") || "-"}\nBuilder's default: ${e.my_default}\n→ answer(task_id="${e.task}", question_id="${e.qid}", text=...)`;
    if (e.kind === "done") return `DONE ${e.task} (${m.title})\nSummary: ${e.summary}\nRisks: ${e.risks || "-"}\nDefaults taken without your answer: ${(e.defaults || []).join("; ") || "none"}${m.branch ? `\nWorktree: ${m.cwd}` : ""}${e.artifacts?.length ? `\nArtifacts: ${e.artifacts.map((a) => path.resolve(m.cwd, a)).join(", ")}` : ""}\n→ call result("${e.task}") to review.`;
    return `${e.kind.toUpperCase()} ${e.task} (${m.title}): ${e.text}`;
  }

  server.tool("answer", "Answer a builder's question. Unblocks it at once.",
    { task_id: z.string(), question_id: z.string(), text: z.string() },
    wrap(async ({ task_id, question_id, text }) => {
      need(task_id);
      C.writeJSON(path.join(C.taskDir(task_id), "answers", `${question_id}.json`), { text, t: C.now() });
      C.log("OPUS", task_id, "answer", text, { qid: question_id });
      return ok("Answer sent.");
    }));

  server.tool("status", "List all tasks, or show one task's recent steps and cost.",
    { task_id: z.string().optional() },
    wrap(async ({ task_id }) => {
      C.sweepExits();
      if (!task_id) {
        const ts = C.allTasks().filter((t) => !["merged", "discarded"].includes(t.state));
        return ok(ts.map((t) => `${t.id}  ${t.state.padEnd(8)} ${t.mode.padEnd(5)} $${C.events(t.id).cost.toFixed(4)}  ${t.title}  — ${t.state === "queued" ? t.waiting || "" : t.progress || ""}`).join("\n") || "No open tasks.");
      }
      const m = need(task_id); const ev = C.events(task_id);
      return ok(`${m.id} ${m.state} ${m.mode} cost $${ev.cost.toFixed(4)}\nprogress: ${m.progress || "-"}\nlast steps:\n${ev.lines.slice(-15).join("\n")}`);
    }));

  server.tool("result", "Review a finished task: builder summary, diff stat, and the acceptance test output (run now in the worktree).",
    { task_id: z.string() },
    wrap(async ({ task_id }) => {
      C.sweepExits(); const m = need(task_id);
      const done = C.readJSON(path.join(C.taskDir(task_id), "done.json"), {});
      const ev = C.events(task_id);
      let out = `${m.id} ${m.title} [${m.state}] cost $${ev.cost.toFixed(4)}\nSummary: ${done.summary || ev.lastText.slice(0, 1500) || "-"}\nRisks: ${done.risks || "-"}\n`;
      if (m.mode === "scout") return ok(out + `\nFull answer:\n${C.clip(done.summary || ev.lastText, 8000)}`);
      C.commitWorktree(task_id);
      out += `Worktree: ${m.cwd}  (branch ${m.branch})\n`;
      if (done.artifacts?.length) out += `Artifacts (open these to check visual output):\n${done.artifacts.map((a) => `  ${path.resolve(m.cwd, a)}${fs.existsSync(path.resolve(m.cwd, a)) ? "" : "  (missing)"}`).join("\n")}\n`;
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
      return ok(C.clip(C.git(m.project, ...args) || "(no changes)", 12000));
    }));

  server.tool("reply", "Send a follow-up instruction to a builder in its same session (review fixes, next step). If the builder is still running (for example it just sent DONE and is closing), the message is queued and delivered the moment its run ends. Restarts a stopped builder.",
    { task_id: z.string(), message: z.string() },
    wrap(async ({ task_id, message }) => {
      let m = need(task_id);
      if (m.state === "merged") return fail(`${task_id} is merged. Use reopen(task_id, message) to continue it on a fresh branch.`);
      if (["queued", "discarded"].includes(m.state)) return fail(`${task_id} is ${m.state}.`);
      if (m.state === "running") {
        const hasDone = fs.existsSync(path.join(C.taskDir(task_id), "done.json"));
        for (let i = 0; hasDone && m.state === "running" && i < 20; i++) { await C.sleep(1000); C.sweepExits(); m = need(task_id); }
      }
      C.log("OPUS", task_id, "reply", message);
      if (m.state === "running") {
        C.addNote(task_id, message, "reply");
        return ok(`${task_id} is still running, so the follow-up is queued and goes to it as soon as this run ends. For something it must know now, use note().`);
      }
      fs.rmSync(path.join(C.taskDir(task_id), "done.json"), { force: true });
      if (m.files?.length) { const c = C.claim(task_id, m.files); if (c.length) return fail(`File conflict: ${c.join(", ")}`); }
      C.setMeta(task_id, { stopReason: null, stallReported: null });
      const queued = C.takeNotes(task_id);
      C.runBuilder(task_id, `FOREMAN TASK ${task_id} — follow-up from the architect:\n${message}${queued ? `\n\n${queued}` : ""}\n\nCall \`done\` again when finished.`);
      return ok(`Sent to ${task_id}; it is running again. Call wait_any.`);
    }));

  server.tool("note", "Tell a RUNNING builder something now, without stopping it (a bug you found in its scope, a changed requirement). It reaches the builder before its next model call. For a stopped or finished builder use reply().",
    { task_id: z.string(), text: z.string() },
    wrap(async ({ task_id, text }) => {
      const m = need(task_id);
      if (m.state !== "running") return fail(`${task_id} is ${m.state}, not running. Use reply().`);
      C.log("OPUS", task_id, "note", text);
      const msg = `ARCHITECT NOTE for task ${task_id} (read it, adjust your work, then carry on): ${text}`;
      if (C.steer(m.session, msg)) return ok("Note delivered; the builder sees it before its next step.");
      C.addNote(task_id, text, "note");
      return ok("Could not reach the session directly, so the note is queued: the builder gets it with its next foreman tool call, or when this run ends.");
    }));

  server.tool("reopen", "Continue a MERGED task in its same builder session (it keeps its context) on a fresh branch from the current HEAD. Use for follow-up rounds instead of a new task with the spec re-sent.",
    { task_id: z.string(), message: z.string().describe("What to do in this round") },
    wrap(async ({ task_id, message }) => {
      const m = need(task_id);
      if (m.state !== "merged") return fail(`${task_id} is ${m.state}. reopen is for merged tasks; use reply() otherwise.`);
      if (m.mode !== "build") return fail("Only build tasks can be reopened.");
      const round = (m.round || 1) + 1;
      const base = C.git(m.project, "rev-parse", "HEAD");
      const branch = `foreman/${task_id}-r${round}`; const cwd = path.join(m.project, ".foreman", "wt", `${task_id}-r${round}`);
      if (m.files?.length) { const c = C.claimCheck(m.project, task_id, m.files); if (c.length) return fail(`Files busy: ${c.join(", ")}`); }
      C.git(m.project, "worktree", "add", "-q", "-b", branch, cwd, base);
      C.setMeta(task_id, { round, base, branch, cwd, stopReason: null, stallReported: null, progress: `round ${round}` });
      if (m.files?.length) C.claim(task_id, m.files);
      fs.rmSync(path.join(C.taskDir(task_id), "done.json"), { force: true });
      C.log("OPUS", task_id, "reply", `reopened (round ${round}): ${message}`);
      C.advancePlan(m.project, m.plan_step, "start");
      C.runBuilder(task_id, `FOREMAN TASK ${task_id} — round ${round}. Your earlier work is merged. You are now in a fresh worktree at ${cwd}, on the latest code.\n\n${message}\n\nCall \`done\` when finished.`);
      return ok(`Reopened ${task_id} as round ${round} in ${cwd}. Call wait_any.`);
    }));

  async function mergeOne(task_id, squash = false) {
    let m = need(task_id);
    if (m.mode !== "build") throw new Error(`${task_id}: scout tasks have nothing to merge`);
    if (m.state === "merged") return `${task_id} already merged`;
    // done() arrives a few seconds before the OpenCode process exits.
    const hasDone = fs.existsSync(path.join(C.taskDir(task_id), "done.json"));
    for (let i = 0; m.state === "running" && hasDone && i < 60; i++) { await C.sleep(1000); C.sweepExits(); m = need(task_id); }
    if (["running", "queued", "starting"].includes(m.state)) throw new Error(`${task_id} is ${m.state}`);
    C.commitWorktree(task_id);
    try {
      if (squash) {
        C.git(m.project, "merge", "--squash", "-q", m.branch);
        C.git(m.project, "commit", "-q", "-m", m.title, "-m", `foreman task ${task_id}`);
      } else C.git(m.project, "merge", "--no-ff", "-q", "-m", `Merge foreman ${task_id}: ${m.title}`, m.branch);
    }
    catch (e) {
      try { C.git(m.project, "merge", "--abort"); } catch { try { C.git(m.project, "reset", "-q", "--merge"); } catch {} }
      throw new Error(`${task_id}: merge conflict, merge aborted. Reply to the builder to rebase on the current branch, or merge by hand.\n${String(e.stderr || e.message).slice(0, 1200)}`);
    }
    cleanup(m); C.setMeta(task_id, { state: "merged" }); C.log("OPUS", task_id, "merged", m.title);
    const planNote = C.advancePlan(m.project, m.plan_step, "merged");
    return `${task_id} merged (${m.title})${planNote ? ` — ${planNote}` : ""}`;
  }

  server.tool("merge", "Merge one or more reviewed tasks into the main checkout's current branch, in the order given, removing their worktrees. With test_cmd, runs it after each merge and stops at the first failure. Starts any queued tasks that were waiting on these.",
    { task_ids: z.array(z.string()).min(1), test_cmd: z.string().optional().describe("Project test command to run after each merge"),
      squash: z.boolean().default(false).describe("One commit per task, titled with the task title, instead of the branch commit plus a merge commit") },
    wrap(async ({ task_ids, test_cmd, squash }) => {
      const out = [];
      for (const id of task_ids) {
        try { out.push(await mergeOne(id, squash)); }
        catch (e) { out.push(`STOPPED: ${e.message}`); break; }
        if (test_cmd) {
          const m = need(id);
          try { execSync(test_cmd, { cwd: m.project, stdio: "pipe", timeout: 600000 }); out.push(`  tests pass after ${id}`); }
          catch (e) { out.push(`  TESTS FAIL after ${id} (exit ${e.status}). Stopped merging.\n${C.clip(`${e.stdout || ""}${e.stderr || ""}`, 2500)}`); break; }
        }
      }
      const started = C.scheduleQueue();
      if (started.length) out.push(`Started queued: ${started.map((i) => `${i} (${C.meta(i).title})`).join(", ")}`);
      return ok(out.join("\n"));
    }));

  server.tool("discard", "Throw away a task: stop it, delete its worktree and branch.",
    { task_id: z.string() },
    wrap(async ({ task_id }) => {
      const m = need(task_id);
      if (m.state === "running") await C.stopTask(task_id, "discarded");
      else C.killOrphans(m.cwd);
      if (m.mode === "build" && m.branch) cleanup(m);
      C.releaseClaims(task_id); C.setMeta(task_id, { state: "discarded" }); C.log("OPUS", task_id, "discarded", m.title);
      const waiting = C.allTasks().filter((t) => t.state === "queued" && (t.depends_on || []).includes(task_id));
      C.scheduleQueue();
      return ok(`Discarded ${task_id}.${waiting.length ? ` These queued tasks depend on it and will never start until you discard or re-delegate them: ${waiting.map((t) => t.id).join(", ")}` : ""}`);
    }));

  server.tool("stop", "Stop a running builder but keep its work (you can reply later to continue).",
    { task_id: z.string() },
    wrap(async ({ task_id }) => {
      need(task_id); const msg = await C.stopTask(task_id, "stopped"); C.sweepExits();
      return ok(msg);
    }));
  function cleanup(m) {
    try { C.git(m.project, "worktree", "remove", "--force", m.cwd); } catch {}
    try { C.git(m.project, "branch", "-D", m.branch); } catch {}
  }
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
      C.setMeta(task_id, { progress: `waiting for architect: ${question.slice(0, 80)}` });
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
    { task_id: z.string(), summary: z.string().describe("What you did, files changed, test result"), risks: z.string().default(""),
      artifacts: z.array(z.string()).default([]).describe("Files you produced that need a look rather than a read: renders, screenshots, images, generated reports (paths relative to your folder)") },
    wrap(async ({ task_id, summary, risks, artifacts }) => {
      const m = need(task_id);
      C.writeJSON(path.join(C.taskDir(task_id), "done.json"), { summary, risks, artifacts, t: C.now() });
      C.inbox(task_id, "done", { summary, risks, artifacts, defaults: m.defaults || [] });
      C.log(task_id, "OPUS", "done", `${summary}${risks ? `\nrisks: ${risks}` : ""}`);
      C.setMeta(task_id, { progress: "done" });
      return ok("Recorded. Stop now; do not do more work.");
    }));
}
