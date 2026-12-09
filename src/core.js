// Shared state for foreman. Everything lives in files under ~/.foreman so the
// planner MCP (in Claude Code) and builder MCPs (in OpenCode) can be separate
// processes with no daemon.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";

export const HOME = process.env.FOREMAN_HOME || path.join(os.homedir(), ".foreman");
export const TASKS = path.join(HOME, "tasks");
export const INBOX = path.join(HOME, "inbox");   // events waiting for the planner
export const LOG = path.join(HOME, "log.jsonl"); // every message, for `foreman tail`
export const CLAIMS = path.join(HOME, "claims");
for (const d of [TASKS, INBOX, CLAIMS]) fs.mkdirSync(d, { recursive: true });

const CLI_DIR = path.join(os.homedir(), "Library/Application Support/ai.opencode.desktop/cli");
const newestCli = () => {
  let versions = [];
  try { versions = fs.readdirSync(CLI_DIR); } catch { return ""; }
  const v = versions.filter((d) => fs.existsSync(path.join(CLI_DIR, d, "opencode-cli")))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
  return v ? path.join(CLI_DIR, v, "opencode-cli") : "";
};
// The CLI to run right now: FOREMAN_OPENCODE wins, then the newest install. An
// OpenCode update deletes the version folder a long-running process started
// with, so every run resolves the path again instead of keeping one from import
// (which spawned a deleted binary and exited 127).
export const opencodePath = () => process.env.FOREMAN_OPENCODE || newestCli();
// Kept for compatibility: the path as it was at import time. Internal code uses
// opencodePath().
export const OPENCODE = opencodePath();

// The background server is what makes steering, interrupting and the context
// read work, so a builder must not run against a transient in-process server.
// `opencode run` does not start the persistent service by itself; it only
// spawns a throwaway server for that one run. Status prints the URL when the
// service is up and "stopped" otherwise, both with exit code 0.
export function ensureService() {
  const cli = opencodePath();
  if (!cli) return false;
  const call = (args) => {
    try {
      return execFileSync(cli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 }).trim();
    } catch { return ""; }
  };
  if (/^https?:\/\//.test(call(["service", "status"]))) return true;
  call(["service", "start"]);
  return /^https?:\/\//.test(call(["service", "status"]));
}
export const MODEL = process.env.FOREMAN_MODEL || "opencode-go/deepseek-v4.1-flash"; // DeepSeek V4.1 Flash 1017 on OpenCode Go
// No limit unless FOREMAN_MAX_PARALLEL is set to a positive number.
export const MAX_PARALLEL = Number(process.env.FOREMAN_MAX_PARALLEL) > 0 ? Number(process.env.FOREMAN_MAX_PARALLEL) : Infinity;
// The context window a builder gets. DeepSeek V4.1 Flash on OpenCode Go has a
// ~1M window and compacts only near 850k, so a long task would carry a window
// nobody wants to pay for: the cap makes OpenCode compact long before that.
// 0 or less turns the cap off.
export const BUILDER_CONTEXT = Number(process.env.FOREMAN_BUILDER_CONTEXT || 400_000);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => new Date().toISOString();
export const readJSON = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
export const writeJSON = (f, v) => { fs.writeFileSync(f + ".tmp", JSON.stringify(v, null, 2)); fs.renameSync(f + ".tmp", f); };

export function log(from, to, kind, text, extra = {}) {
  fs.appendFileSync(LOG, JSON.stringify({ t: now(), from, to, kind, text, ...extra }) + "\n");
}
export function inbox(task, kind, data) {
  const id = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  writeJSON(path.join(INBOX, `${id}.json`), { id, task, kind, t: now(), ...data });
}

export const taskDir = (id) => path.join(TASKS, id);
export const meta = (id) => readJSON(path.join(taskDir(id), "meta.json"));
export const setMeta = (id, patch) => { const m = { ...meta(id), ...patch }; writeJSON(path.join(taskDir(id), "meta.json"), m); return m; };
export const allTasks = () => fs.readdirSync(TASKS).map(meta).filter(Boolean);

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).trim();
}
// The main checkout of the repo that holds `dir`, also when `dir` is inside a
// foreman worktree. Throws a plain message when there is no usable repo.
export function repoRoot(dir) {
  let common;
  try { common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"); }
  catch { throw new Error(`Not a git repository: ${dir}. Run \`git init\` and make a first commit, then try again.`); }
  const root = path.basename(common) === ".git" ? path.dirname(common) : git(dir, "rev-parse", "--show-toplevel");
  try { git(root, "rev-parse", "--verify", "-q", "HEAD"); }
  catch { throw new Error(`The repository at ${root} has no commits yet. Make a first commit (for example .gitignore), then try again.`); }
  return root;
}
export const projectKey = (p) => crypto.createHash("sha1").update(p).digest("hex").slice(0, 12);
export const clip = (s, n = 4000) => (s.length > n ? s.slice(0, n / 2) + `\n…[${s.length - n} chars cut]…\n` + s.slice(-n / 2) : s);

// ── the builder's context window ──
//
// OpenCode resolves its config per directory: the background service reads an
// opencode.json in the folder a session runs in (checked with OpenCode v2.4.6).
// Its own env config (OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT) is read when the
// service starts, so it cannot be set for one run. A builder therefore gets a
// small opencode.json in its worktree, and the file is added to that checkout's
// git exclude so commitWorktree never commits it.
//
// The user's ~/.config/opencode/opencode.json is never touched, and neither is
// the main checkout: scout tasks run there, read-only, uncapped.
export const BUILDER_CONFIG = "opencode.json";

// The config that lowers the model's window. Only the limit is set, so every
// other setting still comes from the user's own config.
export function builderConfigText(limit = BUILDER_CONTEXT) {
  const slash = MODEL.indexOf("/");
  const provider = slash > 0 ? MODEL.slice(0, slash) : "opencode";
  const model = slash > 0 ? MODEL.slice(slash + 1) : MODEL;
  return (
    JSON.stringify({ providers: { [provider]: { models: { [model]: { limit: { context: limit } } } } } }, null, 2) + "\n"
  );
}

// True when `name` is in this checkout's exclude file (the per-worktree one).
export function excludedFromCommit(cwd, name = BUILDER_CONFIG) {
  try {
    const file = excludePath(cwd);
    return fs.readFileSync(file, "utf8").split("\n").some((line) => line.trim() === name);
  } catch {
    return false;
  }
}

function excludePath(cwd) {
  const file = git(cwd, "rev-parse", "--git-path", "info/exclude");
  return path.isAbsolute(file) ? file : path.join(cwd, file);
}

export function ignoreBuilderConfig(cwd) {
  if (excludedFromCommit(cwd)) return true;
  const file = excludePath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${BUILDER_CONFIG}\n`);
  return true;
}

// Give this builder the context cap, or explain in the log why it gets none.
export function applyBuilderContextCap(m) {
  if (!(BUILDER_CONTEXT > 0)) return "off";
  if (m.mode !== "build" || !m.cwd) return "not-build";
  const file = path.join(m.cwd, BUILDER_CONFIG);
  const text = builderConfigText();
  try {
    const tracked = git(m.cwd, "ls-files", "--", BUILDER_CONFIG, "opencode.jsonc").trim();
    if (tracked) {
      log("FOREMAN", m.id, "context", `no context cap: the project has its own ${tracked}`);
      return "project-own";
    }
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") !== text) {
      log("FOREMAN", m.id, "context", `no context cap: ${BUILDER_CONFIG} in the worktree is not foreman's`);
      return "other-file";
    }
    ignoreBuilderConfig(m.cwd);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, text);
      log("FOREMAN", m.id, "context", `builder context capped at ${BUILDER_CONTEXT} tokens`);
      return "capped";
    }
    return "capped";
  } catch (e) {
    log("FOREMAN", m.id, "context", `no context cap: ${String(e.message || e).slice(0, 200)}`);
    return "failed";
  }
}

// Start (or continue) an OpenCode session for a task. Detached, so builders
// keep running if Claude Code restarts. Exit code goes to a file.
export function runBuilder(id, message) {
  const m = meta(id);
  const dir = taskDir(id);
  applyBuilderContextCap(m);
  const args = ["run", "--format", "json", "--thinking", "--auto", "-m", MODEL, "--agent", m.agent,
    "--session", m.session, "--title", `foreman ${id}: ${m.title}`, message];
  try { ensureService(); } catch { /* a builder can still try; it reports the failure itself */ }
  const out = fs.openSync(path.join(dir, "events.jsonl"), "a");
  fs.rmSync(path.join(dir, "exit"), { force: true });
  const child = spawn("/bin/sh", ["-c", '"$0" "$@"; echo $? > "$FOREMAN_EXIT"', opencodePath(), ...args], {
    cwd: m.cwd, detached: true, stdio: ["ignore", out, out],
    env: { ...process.env, FOREMAN_EXIT: path.join(dir, "exit") },
  });
  child.unref();
  setMeta(id, { state: "running", pid: child.pid, exitReported: false, runStarted: now(), stallReported: null });
}

// ── talking to the OpenCode service directly ──
function ocApi(args, input) {
  return execFileSync(opencodePath(), ["api", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000, input });
}
export function interruptSession(session) {
  try { ocApi(["session.interrupt", "--param", `sessionID=${session}`]); return true; } catch { return false; }
}
// Put a message in front of a running builder before its next model call.
export function steer(session, text) {
  try { ocApi(["session.prompt", "--param", `sessionID=${session}`, "-d", JSON.stringify({ text, delivery: "steer" })]); return true; }
  catch { return false; }
}
// Kill processes whose working folder is inside `dir` (background jobs a
// builder left running, like `caffeinate &` or a dev server).
export function killOrphans(dir) {
  if (!dir) return [];
  let out = "";
  try { out = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 }); } catch (e) { out = e.stdout || ""; }
  const killed = []; let pid = null;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && pid && pid !== process.pid && (line.slice(1) === dir || line.slice(1).startsWith(dir + "/"))) {
      let args = "";
      try { args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }); } catch { continue; }
      if (/opencode|foreman-mcp|claude/i.test(args)) continue; // never the service, our MCP, or Claude itself
      try { process.kill(pid, "SIGKILL"); killed.push(pid); } catch {}
    }
  }
  return killed;
}
const exitFile = (id) => path.join(taskDir(id), "exit");
// Stop a builder for real: interrupt the session in the service, kill our
// client process group and leftover background jobs, then record the exit.
export async function stopTask(id, why = "stopped") {
  const m = meta(id); if (!m) return "unknown task";
  if (m.state !== "running") return `${id} is ${m.state}, not running`;
  const interrupted = interruptSession(m.session);
  if (m.pid) { try { process.kill(-m.pid, "SIGTERM"); } catch {} }
  for (let i = 0; i < 10 && !fs.existsSync(exitFile(id)); i++) await sleep(300);
  if (m.pid) { try { process.kill(-m.pid, "SIGKILL"); } catch {} }
  const orphans = killOrphans(m.cwd);
  if (!fs.existsSync(exitFile(id))) fs.writeFileSync(exitFile(id), why);
  setMeta(id, { stopReason: why });
  log("OPUS", id, "stopped", `${why}${orphans.length ? ` (killed ${orphans.length} leftover process${orphans.length > 1 ? "es" : ""})` : ""}`);
  return `Stopped ${id}${interrupted ? " (session interrupted)" : ""}${orphans.length ? `, killed ${orphans.length} leftover background process(es)` : ""}. Its work so far is kept; reply() continues it.`;
}

// ── notes and queued replies ──
const notesFile = (id) => path.join(taskDir(id), "notes.json");
export const readNotes = (id) => readJSON(notesFile(id), []);
export function addNote(id, text, kind) { const n = readNotes(id); n.push({ text, kind, t: now(), delivered: false }); writeJSON(notesFile(id), n); }
// Undelivered notes as one text, marking them delivered.
export function takeNotes(id, kinds = ["note", "reply"]) {
  const n = readNotes(id); const pending = n.filter((x) => !x.delivered && kinds.includes(x.kind));
  if (!pending.length) return "";
  for (const x of pending) x.delivered = true;
  writeJSON(notesFile(id), n);
  return pending.map((x) => `ARCHITECT ${x.kind === "reply" ? "FOLLOW-UP" : "NOTE"}: ${x.text}`).join("\n\n");
}

// Parse OpenCode's JSON event stream: short lines for Opus, structured steps
// for the dashboard, and token/cost totals.
export function events(id) {
  const f = path.join(taskDir(id), "events.jsonl");
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const out = { lines: [], steps: [], cost: 0, lastText: "", tokens, lastAt: null };
  if (!fs.existsSync(f)) return out;
  for (const raw of fs.readFileSync(f, "utf8").split("\n")) {
    if (!raw.startsWith("{")) continue;
    let e; try { e = JSON.parse(raw); } catch { continue; }
    const p = e.part || {}; const t = e.timestamp ? new Date(e.timestamp).toISOString() : null;
    if (t) out.lastAt = t;
    if (e.type === "step_finish") {
      out.cost += p.cost || 0; const k = p.tokens || {};
      tokens.input += k.input || 0; tokens.output += k.output || 0; tokens.reasoning += k.reasoning || 0;
      tokens.cacheRead += k.cache?.read || 0; tokens.cacheWrite += k.cache?.write || 0;
    }
    if (e.type === "text" && p.text) {
      out.lastText = p.text; out.lines.push(`text: ${p.text.slice(0, 200)}`);
      out.steps.push({ t, kind: "text", text: p.text.slice(0, 2000) });
    }
    if (e.type === "tool_use") {
      const input = JSON.stringify(p.state?.input || {});
      out.lines.push(`tool ${p.tool} ${p.state?.status || ""} ${input.slice(0, 120)}`);
      out.steps.push({ t, kind: "tool", tool: p.tool, status: p.state?.status || "", text: input.slice(0, 600),
        output: String(p.state?.output ?? "").slice(0, 1500) });
    }
    if (e.type === "error") {
      out.lines.push(`ERROR: ${e.error?.message?.slice(0, 300)}`);
      out.steps.push({ t, kind: "error", text: String(e.error?.message || "").slice(0, 1000) });
    }
  }
  return out;
}

// ── plan (one per project) ──
export const PLANS = path.join(HOME, "plans");
fs.mkdirSync(PLANS, { recursive: true });
export const planFile = (project) => path.join(PLANS, projectKey(project) + ".json");
export const readPlan = (project) => readJSON(planFile(project));
export const writePlan = (project, plan) => writeJSON(planFile(project), { ...plan, project, updated: now() });

// ── task creation, queue and start ──
const BUILD_STATES_ACTIVE = ["running", "starting"];
export const runningBuilds = () => allTasks().filter((t) => BUILD_STATES_ACTIVE.includes(t.state) && t.mode === "build").length;

export function createTask({ title, spec, files = [], test_cmd, mode = "build", project, depends_on = [], plan_step }) {
  const id = `t${Date.now().toString(36)}${crypto.randomBytes(1).toString("hex")}`;
  const dir = taskDir(id); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.md"), spec);
  writeJSON(path.join(dir, "meta.json"), { id, title, mode, files, test_cmd, project, depends_on, plan_step: plan_step || null,
    session: "ses_foreman" + crypto.randomBytes(6).toString("hex"), agent: mode === "scout" ? "scout" : "builder",
    created: now(), state: "queued", cwd: project, branch: null, base: null });
  log("OPUS", id, "spec", `${title}\n${spec}`, { mode, files, depends_on });
  return id;
}

// Why a queued task cannot start yet, or null if it can.
export function blockedBy(m) {
  for (const d of m.depends_on || []) {
    const dm = meta(d);
    if (!dm) return `unknown dependency ${d}`;
    if (dm.mode === "build" ? dm.state !== "merged" : !["done", "merged"].includes(dm.state)) return `waiting for ${d} (${dm.title}) to be ${dm.mode === "build" ? "merged" : "done"}`;
  }
  if (m.mode === "build" && runningBuilds() >= MAX_PARALLEL) return `all ${MAX_PARALLEL} builder slots busy`;
  if (m.mode === "build" && m.files?.length) {
    const c = claimCheck(m.project, m.id, m.files);
    if (c.length) return `files busy: ${c.join(", ")}`;
  }
  return null;
}

export function startTask(id) {
  const m = meta(id); const proj = m.project;
  let cwd = proj, branch = null; const base = git(proj, "rev-parse", "HEAD");
  if (m.mode === "build") {
    const common = git(proj, "rev-parse", "--git-common-dir");
    const ex = path.join(path.isAbsolute(common) ? common : path.join(proj, common), "info", "exclude");
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    if (!(fs.existsSync(ex) && fs.readFileSync(ex, "utf8").includes(".foreman/"))) fs.appendFileSync(ex, "\n.foreman/\n");
    branch = `foreman/${id}`; cwd = path.join(proj, ".foreman", "wt", id);
    git(proj, "worktree", "add", "-q", "-b", branch, cwd, base);
    if (m.files?.length) claim(id, m.files);
  }
  setMeta(id, { cwd, branch, base, started: now() });
  advancePlan(m.project, m.plan_step, "start");
  const msg = [
    `FOREMAN TASK ${id}: ${m.title}`,
    `Your task_id is "${id}". Pass it to every foreman tool call.`,
    m.mode === "build" ? `Files you own: ${m.files.join(", ") || "(none listed; ask before big changes)"}` : "This is a READ-ONLY scout task. Do not edit anything.",
    m.test_cmd ? `Acceptance test command: ${m.test_cmd}` : "",
    "", "SPEC:", fs.readFileSync(path.join(taskDir(id), "spec.md"), "utf8"), "",
    "When finished, call the foreman `done` tool. Ask the architect (ask_architect) about anything the rules say you must not decide alone.",
  ].join("\n");
  log("OPUS", id, "start", `${m.title} started${m.depends_on?.length ? ` (after ${m.depends_on.join(", ")})` : ""}`);
  runBuilder(id, msg);
}

// Start every queued task that can start. Returns ids started.
export function scheduleQueue() {
  const started = [];
  for (const m of allTasks().filter((t) => t.state === "queued").sort((a, b) => a.created.localeCompare(b.created))) {
    const why = blockedBy(m);
    if (why) { if (m.waiting !== why) setMeta(m.id, { waiting: why }); continue; }
    try { startTask(m.id); started.push(m.id); }
    catch (e) { setMeta(m.id, { state: "failed", waiting: String(e.message).slice(0, 300) });
      inbox(m.id, "stopped", { text: `Could not start: ${String(e.message).slice(0, 300)}` }); }
  }
  return started;
}

// Turn finished builder processes into inbox events (called by the planner).
export const STALL_MS = Number(process.env.FOREMAN_STALL_MIN || 5) * 60_000;

// A run that died on a network error is worth restarting: nothing was the
// builder's fault and the files it wrote are already on disk. Retry at most
// twice per task; anything else keeps today's behaviour.
const NETWORK_ERROR = /ECONNRESET|ETIMEDOUT|socket connection was closed|fetch failed|network/i;
const MAX_AUTO_RETRIES = 2;
const RETRY_MESSAGE = "Your run was cut off by a network error, not by anything you did. Continue from where you were; check the files you already wrote first.";
function lastErrorMessage(id) {
  const steps = events(id).steps;
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i].kind === "error") return steps[i].text || "";
  return "";
}
// The log line when this exit deserves a retry, or "" when it does not.
function retryReason(m) {
  const used = Number(m.autoRetries) || 0;
  if (used >= MAX_AUTO_RETRIES) return "";
  if (!NETWORK_ERROR.test(lastErrorMessage(m.id))) return "";
  return `network error, restarting in the same session (auto-retry ${used + 1}/${MAX_AUTO_RETRIES})`;
}
function openQuestion(id) {
  const qd = path.join(taskDir(id), "questions"); if (!fs.existsSync(qd)) return false;
  return fs.readdirSync(qd).some((f) => !fs.existsSync(path.join(taskDir(id), "answers", f)));
}
function checkStall(m) {
  const ev = events(m.id);
  const last = [ev.lastAt, m.progressAt, m.runStarted].filter(Boolean).map(Date.parse).reduce((a, b) => Math.max(a, b), 0);
  if (!last || openQuestion(m.id)) return;
  if (Date.now() - last < STALL_MS) return;
  if (m.stallReported && Date.parse(m.stallReported) >= last) return; // already told Opus about this silence
  setMeta(m.id, { stallReported: new Date(last).toISOString() });
  const mins = Math.round((Date.now() - last) / 60000);
  inbox(m.id, "stalled", { text: `No new step for ${mins} min. Last steps:\n${ev.lines.slice(-4).join("\n") || "(none)"}\n→ stop("${m.id}") then reply() to continue, note() to nudge, or keep waiting.` });
  log(m.id, "OPUS", "stalled", `no new step for ${mins} min`);
}

export function sweepExits() {
  for (const m of allTasks()) {
    if (m.state !== "running" || m.exitReported) continue;
    const ef = path.join(taskDir(m.id), "exit");
    if (!fs.existsSync(ef)) { checkStall(m); continue; }
    const code = fs.readFileSync(ef, "utf8").trim();
    commitWorktree(m.id);
    // Follow-ups or notes that arrived while it ran: continue the same session.
    const pending = takeNotes(m.id);
    if (pending && m.stopReason !== "stopped") {
      fs.rmSync(path.join(taskDir(m.id), "done.json"), { force: true });
      log("OPUS", m.id, "reply", "delivering queued follow-up");
      runBuilder(m.id, `FOREMAN TASK ${m.id}\n${pending}\n\nCall \`done\` again when finished.`);
      continue;
    }
    const done = readJSON(path.join(taskDir(m.id), "done.json"));
    if (!done && m.stopReason !== "stopped") {
      const why = retryReason(m);
      if (why) {
        setMeta(m.id, { autoRetries: (Number(m.autoRetries) || 0) + 1 });
        log("FOREMAN", m.id, "retry", why);
        try { runBuilder(m.id, RETRY_MESSAGE); continue; }
        catch (e) { log("FOREMAN", m.id, "retry", `could not restart: ${String(e.message).slice(0, 300)}`); }
      }
    }
    const state = done ? "done" : "stopped";
    setMeta(m.id, { state, exitReported: true, exitCode: code });
    if (!done) {
      const ev = events(m.id);
      if (!m.stopReason) inbox(m.id, "stopped", { text: `Builder process ended (exit ${code}) without calling done. Last text: ${ev.lastText.slice(0, 600)}` });
      log(m.id, "OPUS", "stopped", `exit ${code} without done`);
    }
    killOrphans(m.cwd);
    releaseClaims(m.id);
  }
  scheduleQueue();
}

export function commitWorktree(id) {
  const m = meta(id);
  if (!m.branch) return;
  try {
    git(m.cwd, "add", "-A");
    git(m.cwd, "-c", "user.name=foreman", "-c", "user.email=foreman@local", "commit", "-q", "-m", `foreman ${id}: ${m.title}`);
  } catch { /* nothing to commit */ }
}

// File claims: one JSON map per project, path -> task id.
const claimFile = (project) => path.join(CLAIMS, projectKey(project) + ".json");
export function claimCheck(project, id, paths) {
  const map = readJSON(claimFile(project), {}); const conflicts = [];
  for (const p of paths) {
    const owner = map[p];
    if (owner && owner !== id && BUILD_STATES_ACTIVE.includes(meta(owner)?.state)) conflicts.push(`${p} (${owner})`);
  }
  return conflicts;
}
export function claim(id, paths) {
  const m = meta(id); const f = claimFile(m.project);
  const map = readJSON(f, {}); const conflicts = [];
  for (const p of paths) {
    const owner = map[p];
    if (owner && owner !== id && meta(owner)?.state === "running") conflicts.push(`${p} (owned by ${owner}: ${meta(owner).title})`);
  }
  if (conflicts.length) return conflicts;
  for (const p of paths) map[p] = id;
  writeJSON(f, map); return [];
}
export function releaseClaims(id) {
  const m = meta(id); if (!m) return;
  const f = claimFile(m.project); const map = readJSON(f, {});
  for (const k of Object.keys(map)) if (map[k] === id) delete map[k];
  writeJSON(f, map);
}

// Move a plan step: "start" sets todo → doing; "merged" sets doing → done when
// every task of that step is merged or discarded. Returns a note or "".
export function advancePlan(project, stepId, why) {
  if (!stepId) return "";
  const plan = readPlan(project); const st = plan?.steps.find((x) => x.id === stepId);
  if (!st) return "";
  if (why === "start" && st.status === "todo") {
    st.status = "doing"; writePlan(project, plan); log("OPUS", "PLAN", "plan_step", `${stepId} → doing (first task started)`, { project });
    return `plan step ${stepId} → doing`;
  }
  if (why === "merged" && ["todo", "doing"].includes(st.status)) {
    const left = allTasks().filter((t) => t.project === project && t.plan_step === stepId && !["merged", "discarded"].includes(t.state));
    if (left.length) return "";
    st.status = "done"; writePlan(project, plan); log("OPUS", "PLAN", "plan_step", `${stepId} → done (all its tasks merged)`, { project });
    return `plan step ${stepId} → done (all its tasks merged; set it back with plan_step if more is needed)`;
  }
  return "";
}

// Files the task changed that are not in its own list.
export function unlistedFiles(m) {
  if (!m.branch || !m.base) return [];
  let changed = [];
  try { changed = git(m.project, "diff", "--name-only", `${m.base}..${m.branch}`).split("\n").filter(Boolean); } catch {}
  const own = new Set(m.files || []);
  return changed.filter((f) => !own.has(f));
}
