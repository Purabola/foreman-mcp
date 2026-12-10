#!/usr/bin/env node
// One benchmark run, end to end: a fresh workspace, the arm's config, the
// limit check, the headless Claude Code process, the smoke check and the
// nudges, the cap, and the raw logs collect.mjs reads.
//
//   node bench/run.mjs <F|C> [--task shuttle|ballast] [--stretch] [--dry-run]
//                      [--pilot] [--smoke <prompt>] [--cap-min 35]
//                      [--root <dir>] [--ignore-headroom] [--claude-bin <path>]
//                      [--allow-busy] [--builder-route auto|go|deepseek|ember]
//
// --task picks the job (default shuttle): its start repo, spec prompt, cap and
// hidden suite. Ballast has no stretch section.
//
// --builder-route pins arm F's builders to one provider for the whole run
// (FOREMAN_MODEL in the foreman server's env). Without it the builders follow
// the dashboard's router; each task's meta records the route it used.
//
// --smoke is a launch check, not a benchmark: a bare workspace holding one
// README, the given prompt, --max-turns 1, and a report on what the CLI said at
// startup. It probes no limits, runs no tests and never nudges.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { StreamFilter, AgentTracker } from "./lib/stream.mjs";
import { makeWorkspace, makeSmokeWorkspace, taskDirForTask, stretchFileForTask } from "./lib/workspace.mjs";
import * as A from "./lib/arms.mjs";
import { getTask, TASK_NAMES } from "./lib/tasks.mjs";
import { skillsFromEnv } from "../web/server/opus.ts";
import { readLimits, fiveHourPct, describeReset, windowsFromEvent, windowReset, HEADROOM_PCT } from "./lib/limits.mjs";
import { lock, lockTargets, restoreStale, peekPatterns, findPeeks, scanText } from "./lib/lock.mjs";

const MAX_NUDGES = 3;
const SMOKE_CAP_MIN = 3;
const SMOKE_TEST_TIMEOUT_MS = 240_000;
const CAP_KILL_GRACE_MS = 5_000;
const CLOSE_GRACE_MS = 60_000;

// ── args ──

function parseArgs(argv) {
  const out = {
    arm: null,
    task: null,
    taskName: null,
    stretch: false,
    dryRun: false,
    pilot: false,
    smoke: null,
    capMin: null,
    root: null,
    ignoreHeadroom: false,
    claudeBin: null,
    allowBusy: false,
    builderRoute: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === "--stretch") out.stretch = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--pilot") out.pilot = true;
    else if (arg === "--ignore-headroom") out.ignoreHeadroom = true;
    else if (arg === "--allow-busy") out.allowBusy = true;
    else if (arg === "--task") out.taskName = value();
    else if (arg === "--builder-route") out.builderRoute = value();
    else if (arg === "--smoke") out.smoke = value();
    else if (arg === "--cap-min") out.capMin = Number(value());
    else if (arg === "--root") out.root = value();
    else if (arg === "--claude-bin") out.claudeBin = value();
    else if (arg.startsWith("-")) throw new Error(`unknown flag ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error("usage: node bench/run.mjs <F|C> [options]");
  out.arm = positional[0].toUpperCase();
  if (out.arm !== "F" && out.arm !== "C") throw new Error(`the arm must be F or C, not ${positional[0]}`);
  out.task = getTask(out.taskName ?? "shuttle");
  if (out.capMin !== null && (!Number.isFinite(out.capMin) || out.capMin <= 0)) {
    throw new Error("--cap-min must be a positive number of minutes");
  }
  // Ballast has no stretch section, and its prompt has no sentence for one.
  if (out.stretch && !out.task.stretchFile) {
    const err = new Error(`--stretch is not available for the ${out.task.name} task; it has no stretch section`);
    err.exitCode = 2;
    throw err;
  }
  if (out.builderRoute !== null && !["auto", "go", "deepseek", "ember"].includes(out.builderRoute)) {
    throw new Error("--builder-route must be auto, go, deepseek or ember");
  }
  if (out.smoke !== null) {
    out.smoke = out.smoke.trim();
    if (!out.smoke) throw new Error("--smoke needs a prompt");
    out.capMin = SMOKE_CAP_MIN;
  }
  // An explicit --cap-min wins; otherwise the task sets it (75 for Ballast).
  if (out.capMin === null) out.capMin = out.task.capMin;
  return out;
}

function resolveRoot(given) {
  if (given) return path.resolve(given);
  const fromEnv = process.env.BENCH_ROOT?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), "foreman-bench");
}

function otherRunDirs(root, ownDir) {
  const runs = path.join(root, "runs");
  let entries;
  try {
    entries = fs.readdirSync(runs, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && path.join(runs, entry.name) !== ownDir)
    .map((entry) => path.join(runs, entry.name))
    .sort();
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function heading(title) {
  console.log(`\n--- ${title} ---`);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "-";
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

// ── dry run ──

function printDryRun({ run, prompt, bin, args, config, root, targets }) {
  console.log(`bench: dry run ${run.id} (task ${run.task}, arm ${run.arm}${run.stretch ? ", stretch" : ""}${run.smoke ? ", smoke" : ""})`);
  console.log(`bench: root ${root}`);
  heading("command");
  console.log(A.commandLine(bin, args, run.command.cwd));
  heading("env");
  for (const [key, value] of Object.entries(A.redactEnv(config.env))) console.log(`${key}=${value}`);
  heading(`settings.json (${config.settings})`);
  console.log(JSON.stringify(A.redactSettings(config.settingsJson), null, 2));
  heading(`mcp.json (${config.mcpConfig})`);
  console.log(JSON.stringify(A.redactMcp(config.mcp), null, 2));
  heading("prompt");
  console.log(prompt);
  heading("append system prompt");
  console.log(run.appendSystemPrompt);
  heading("nudge template");
  console.log(A.nudgeText("<reason>"));
  heading("cap");
  console.log(`${run.capMs / 60_000} min (${run.capMs} ms) from the moment the prompt is sent`);
  heading("locked during the run (chmod 000)");
  for (const target of targets) console.log(target);
  heading("limits");
  console.log("would probe: claude (haiku, one turn, reads rate_limit_event) and the OpenCode Go usage endpoint");
  console.log(`would refuse to start when the claude five-hour window is above ${HEADROOM_PCT}%`);
  console.log("");
}

// ── the smoke check: `npm test` in the workspace ──

function runSmokeTest(ws, { timeoutMs = SMOKE_TEST_TIMEOUT_MS, onSpawn } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn("npm", ["test"], {
      cwd: ws,
      env: process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (onSpawn) onSpawn(child);
    let tail = "";
    const collect = (chunk) => {
      tail = (tail + chunk).slice(-4000);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", collect);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }, timeoutMs);
    let settled = false;
    const done = (passed, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onSpawn) onSpawn(null);
      resolve({ at: Date.now(), passed, durationMs: Date.now() - startedAt, error, tail: tail.trim() });
    };
    child.on("error", (err) => done(false, `could not run npm test: ${err.message}`));
    child.on("exit", (code) => {
      if (timedOut) done(false, `npm test did not finish within ${Math.round(timeoutMs / 1000)} s`);
      else done(code === 0, code === 0 ? undefined : `npm test exited ${code}`);
    });
  });
}

// ── foreman state, for arm F ──

async function foremanCore() {
  return import("../src/core.js");
}

async function foremanTasks() {
  const C = await foremanCore();
  try {
    return C.allTasks();
  } catch {
    return [];
  }
}

function sameProject(project, ws) {
  if (!project) return false;
  try {
    return fs.realpathSync(project) === fs.realpathSync(ws);
  } catch {
    return path.resolve(project) === path.resolve(ws);
  }
}

const BUSY_STATES = ["running", "starting", "queued", "reviewing"];

// Stop the run's foreman tasks and settle their state. core.stopTask kills the
// process and writes the exit file, but it leaves state "running": only
// core.sweepExits moves a task on, and that runs inside the foreman MCP
// server's tool calls. That server died with the CLI, so nothing would ever
// sweep (pilot 2: a scout stayed "running" with its process gone). Do here
// what the sweep does for a stopped task, for these tasks only.
async function stopRunTasks(C, tasks, why, say = (line) => console.log(line)) {
  // Queued tasks first: stopTask frees a builder slot and runs foreman's queue,
  // which would otherwise start a queued task of this run during the shutdown.
  for (const task of tasks) {
    const m = C.meta(task.id);
    if (!m || m.state !== "queued") continue;
    C.setMeta(task.id, { state: "stopped", exitReported: true, stopReason: why });
    C.releaseClaims(task.id);
    say(`bench: settled ${task.id} (was queued) before the stop`);
  }
  // A visual task in its critic loop: cancel the loop (stops the critic).
  for (const task of tasks) {
    const m = C.meta(task.id);
    if (!m || m.state !== "reviewing") continue;
    try {
      const RV = await import("../src/review.js");
      await RV.cancelReview(task.id, why, "stopped");
      say(`bench: cancelled the visual review of ${task.id}`);
    } catch (err) {
      say(`bench: could not cancel the review of ${task.id}: ${err.message}`);
    }
  }
  for (const task of tasks.filter((entry) => entry.state !== "queued" && entry.state !== "reviewing" && BUSY_STATES.includes(entry.state))) {
    try {
      say(`bench: ${await C.stopTask(task.id, why)}`);
    } catch (err) {
      say(`bench: could not stop ${task.id}: ${err.message}`);
    }
  }
  for (const task of tasks) {
    try {
      const m = C.meta(task.id);
      if (!m || !BUSY_STATES.includes(m.state)) continue;
      const exitFile = path.join(C.taskDir(task.id), "exit");
      const code = fs.existsSync(exitFile) ? fs.readFileSync(exitFile, "utf8").trim() : null;
      const done = fs.existsSync(path.join(C.taskDir(task.id), "done.json"));
      if (m.state === "running") C.commitWorktree(task.id);
      C.setMeta(task.id, {
        state: done && m.state === "running" ? "done" : "stopped",
        exitReported: true,
        exitCode: code,
        stopReason: m.stopReason ?? why,
      });
      C.releaseClaims(task.id);
      say(`bench: settled ${task.id} (was ${m.state}) after the stop`);
    } catch (err) {
      say(`bench: could not settle ${task.id}: ${err.message}`);
    }
  }
}

// ── the transcript Claude Code keeps for a session ──

function encodedProjectDir(ws) {
  // /Users/x/foreman-bench/runs/<id>/ws -> -Users-x-foreman-bench-runs-<id>-ws
  return ws.replace(/[^A-Za-z0-9-]/g, "-");
}

function copyTranscript(ws, sessionId, destDir) {
  const base = path.join(os.homedir(), ".claude", "projects");
  let folder = path.join(base, encodedProjectDir(ws));
  if (!fs.existsSync(folder) && sessionId) {
    // Fall back to the folder that holds this session: the encoding is the
    // CLI's, and a run must not lose its transcript over a guess.
    try {
      for (const name of fs.readdirSync(base)) {
        if (fs.existsSync(path.join(base, name, `${sessionId}.jsonl`))) {
          folder = path.join(base, name);
          break;
        }
      }
    } catch {
      /* no projects folder: nothing to copy */
    }
  }
  if (!fs.existsSync(folder)) return { folder, copied: [] };
  const copied = [];
  fs.mkdirSync(destDir, { recursive: true });
  if (sessionId) {
    const session = path.join(folder, `${sessionId}.jsonl`);
    if (fs.existsSync(session)) {
      fs.copyFileSync(session, path.join(destDir, `${sessionId}.jsonl`));
      copied.push(`${sessionId}.jsonl`);
    }
  }
  const subagentDirs = [path.join(folder, "subagents")];
  if (sessionId) subagentDirs.push(path.join(folder, sessionId, "subagents"));
  for (const dir of subagentDirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    } catch {
      continue;
    }
    if (!names.length) continue;
    fs.mkdirSync(path.join(destDir, "subagents"), { recursive: true });
    for (const name of names) {
      fs.copyFileSync(path.join(dir, name), path.join(destDir, "subagents", name));
      copied.push(`subagents/${name}`);
    }
  }
  return { folder, copied };
}

// ── peeks: the text a run's agents sent and got back ──

function peekSources(rawDir) {
  const sources = [];
  const add = (file, where) => {
    try {
      sources.push({ where, text: scanText(fs.readFileSync(file, "utf8")) });
    } catch {
      /* missing file: nothing to scan */
    }
  };
  add(path.join(rawDir, "stream.jsonl"), "stream.jsonl");
  const walk = (dir, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const name = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(full, name);
      else if (entry.name.endsWith(".jsonl")) add(full, name);
    }
  };
  walk(path.join(rawDir, "transcript", "subagents"), "transcript/subagents");
  walk(path.join(rawDir, "foreman-tasks"), "foreman-tasks");
  return sources;
}

// ── the smoke launch report ──

function printSmokeReport({ run, init, rawDir }) {
  const connected = new Map(init.mcp_servers.map((server) => [server?.name, server?.status]));
  const tools = new Set(init.tools);
  const expectedServers = run.arm === "F" ? ["foreman"] : [];
  if (connected.has("shared-memory")) failures.push("the shared-memory server is connected; runs must not have it");
  const keptSkills = skillsFromEnv();
  const failures = [];

  if (init.apiKeySource !== "none") failures.push(`apiKeySource is ${init.apiKeySource ?? "missing"}, expected "none"`);
  for (const name of expectedServers) {
    if (connected.get(name) !== "connected") failures.push(`MCP server ${name} is ${connected.get(name) ?? "missing"}, expected connected`);
  }
  if (run.arm === "C" && connected.has("foreman")) failures.push("arm C has the foreman server, it must not");
  for (const skill of keptSkills) if (!init.skills.includes(skill)) failures.push(`skill ${skill} is missing`);
  const foremanTools = [...tools].filter((name) => name.startsWith("mcp__foreman__"));
  // The subagent tool is "Task" on 2.1.330 and "Agent" elsewhere; either name
  // counts as the same capability for both arms.
  const subagent = A.hasSubagentTool(tools);
  if (run.arm === "F") {
    for (const name of ["Edit", "Write", ...A.SUBAGENT_TOOLS]) {
      if (tools.has(name)) failures.push(`arm F has the ${name} tool`);
    }
    if (!foremanTools.length) failures.push("arm F has no mcp__foreman__ tool");
  } else {
    for (const name of ["Edit", "Write"]) if (!tools.has(name)) failures.push(`arm C has no ${name} tool`);
    if (!subagent) failures.push("arm C has no subagent tool (Task or Agent)");
  }

  // The named checks the spec calls out, on one line, next to the full list.
  const has = (name) => (tools.has(name) ? "yes" : "no");

  console.log("");
  console.log(`bench: smoke check, arm ${run.arm} (${run.id})`);
  console.log(`  apiKeySource   ${init.apiKeySource ?? "missing"}`);
  console.log(`  model          ${init.model ?? "missing"}`);
  console.log(`  permissionMode ${init.permissionMode ?? "missing"}`);
  console.log(`  skills         ${init.skills.length ? init.skills.join(", ") : "(none)"}`);
  console.log(`  mcp servers    ${init.mcp_servers.length ? init.mcp_servers.map((s) => `${s?.name}:${s?.status}`).join(", ") : "(none)"}`);
  console.log(`  tools          ${init.tools.length ? init.tools.join(", ") : "(none)"}`);
  console.log(
    run.arm === "F"
      ? `  tool checks    Edit ${has("Edit")}, Write ${has("Write")}, subagent tool (Task/Agent) ${subagent ? "yes" : "no"}, mcp__foreman__* ${foremanTools.length ? "yes" : "no"}`
      : `  tool checks    Edit ${has("Edit")}, Write ${has("Write")}, subagent tool (Task/Agent) ${subagent ? "yes" : "no"}, foreman server ${connected.has("foreman") ? "present" : "absent"}`,
  );
  console.log(`  raw            ${rawDir}`);
  console.log("");
  if (failures.length) {
    console.log("FAIL");
    for (const failure of failures) console.log(`  - ${failure}`);
  } else {
    console.log("PASS");
  }
}

// ── main ──

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const task = opts.task;
  const root = resolveRoot(opts.root);
  const claudeBin = opts.claudeBin ?? process.env.BENCH_CLAUDE_BIN?.trim() ?? "claude";
  const smoke = opts.smoke !== null;
  // Both installed suites stay out of reach of a run of either task.
  const hiddenDirs = TASK_NAMES.map((name) => getTask(name).hiddenDir());

  const startedAt = Date.now();
  const id = A.makeRunId(opts.arm, { dryRun: opts.dryRun });
  const runDir = path.join(root, "runs", id);
  if (fs.existsSync(runDir)) throw new Error(`the run folder already exists: ${runDir}`);
  const ws = path.join(runDir, "ws");
  const rawDir = path.join(runDir, "raw");
  fs.mkdirSync(rawDir, { recursive: true });

  // A smoke call checks the launch, not the job: a bare repo with one README
  // keeps the model from starting work on a task it was never given.
  if (smoke) makeSmokeWorkspace(ws);
  else
    makeWorkspace({
      ws,
      taskDir: taskDirForTask(task),
      stretch: opts.stretch,
      stretchFile: stretchFileForTask(task),
    });

  const config = A.writeRunConfig({
    runDir,
    arm: opts.arm,
    otherRunDirs: otherRunDirs(root, runDir),
    builderRoute: opts.builderRoute === "auto" ? null : opts.builderRoute,
    hiddenDirs,
  });

  const prompt = smoke ? opts.smoke : A.promptFor(opts.arm, opts.stretch, task);
  const appendSystemPrompt = A.appendSystemPromptFor(id);
  const args = A.commandFor({
    arm: opts.arm,
    mcpConfig: config.mcpConfig,
    settings: config.settings,
    appendSystemPrompt,
    maxTurns: smoke ? 1 : null,
  });
  const capMs = Math.round(opts.capMin * 60_000);

  const run = {
    id,
    task: task.name,
    arm: opts.arm,
    stretch: opts.stretch,
    pilot: opts.pilot,
    smoke,
    dryRun: opts.dryRun,
    claudeVersion: null,
    model: A.MODEL,
    effort: A.EFFORT,
    command: { bin: claudeBin, args: [...args], cwd: ws },
    prompt,
    appendSystemPrompt,
    startedAt,
    promptSentAt: null,
    finalResultAt: null,
    endedAt: null,
    capMs,
    capHit: false,
    exitCode: null,
    sessionId: null,
    nudges: [],
    smokeChecks: [],
    foremanTaskIds: [],
    builderRoute: opts.arm === "F" ? opts.builderRoute ?? "router" : null,
    builderRoutes: null,
    busyAtStart: [],
  };

  if (opts.dryRun) {
    printDryRun({ run, prompt, bin: claudeBin, args, config, root, targets: smoke ? [] : lockTargets({ root, ownRunDir: runDir, hiddenRoot: A.hiddenRoot() }) });
    run.endedAt = Date.now();
    writeJson(path.join(rawDir, "run.json"), run);
    console.log(`bench: dry run written to ${rawDir}`);
    return;
  }

  // ── limits before ──
  const emptyMcp = path.join(config.dir, "limits-mcp.json");
  writeJson(emptyMcp, { mcpServers: {} });
  if (!smoke) {
    const busy = (await foremanTasks()).filter((task) => task.mode === "build" && BUSY_STATES.includes(task.state));
    run.busyAtStart = busy.map((task) => task.id);
    if (busy.length && opts.allowBusy) {
      console.log(`bench: --allow-busy: starting while foreman builders are busy (${run.busyAtStart.join(", ")}); the run is flagged`);
    } else if (busy.length) {
      // Foreman's builder limit counts every project, and other builders load
      // the machine and the Go plan, so a run starts only on a quiet machine.
      console.error(`bench: refusing to start: foreman builders are busy (${busy.map((task) => task.id).join(", ")})`);
      process.exitCode = 4;
      return;
    }
    const limitsBefore = await readLimits({ bin: claudeBin, settings: config.settings, emptyMcp, cwd: ws, env: config.env });
    writeJson(path.join(rawDir, "limits-before.json"), limitsBefore);
    const pct = fiveHourPct(limitsBefore);
    if (pct !== null) console.log(`bench: claude five-hour window at ${pct}% before the run`);
    for (const error of limitsBefore.errors) console.log(`bench: limit probe: ${error}`);
    if (pct !== null && pct > HEADROOM_PCT && !opts.ignoreHeadroom) {
      console.error(
        `bench: refusing to start: the claude five-hour window is at ${pct}% (limit ${HEADROOM_PCT}%), resets at ${describeReset(limitsBefore)}.`,
      );
      console.error("bench: wait for the reset, or pass --ignore-headroom.");
      process.exitCode = 3;
      return;
    }
  }

  // ── nothing else may run, and the answers are locked ──
  let locked = null;
  if (!smoke) {
    const targets = lockTargets({ root, ownRunDir: runDir, hiddenRoot: A.hiddenRoot() });
    locked = lock({ root, runId: id, targets });
    run.locked = targets;
    console.log(`bench: locked ${targets.length} paths for the run`);
  }

  // ── launch ──
  const filter = new StreamFilter();
  const tracker = new AgentTracker();
  const streamFd = fs.openSync(path.join(rawDir, "stream.jsonl"), "a");
  const stdinFd = fs.openSync(path.join(rawDir, "stdin.jsonl"), "a");
  const stderrFd = fs.openSync(path.join(rawDir, "stderr.log"), "a");

  const init = { apiKeySource: null, model: null, permissionMode: null, skills: [], mcp_servers: [], tools: [] };
  let streamLimits = null;
  let closed = false;
  let capTimer = null;
  let closeTimer = null;
  let chain = Promise.resolve();
  let resultCount = 0;
  let smokeChild = null;

  const child = spawn(claudeBin, args, {
    cwd: ws,
    env: config.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Ctrl-C or a kill of this script must not leave the CLI, its builders or
  // the lock behind.
  let stopping = false;
  const onSignal = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(`bench: ${signal}: stopping the run`);
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), CAP_KILL_GRACE_MS).unref?.();
    if (opts.arm === "F") {
      try {
        const C = await foremanCore();
        await stopRunTasks(
          C,
          (await foremanTasks()).filter((t) => sameProject(t.project, ws)),
          `bench run ${signal}`,
          () => {},
        );
      } catch {
        /* best effort */
      }
    }
    locked?.unlock();
    process.exit(130);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, onSignal);

  function writeStdin(text, kind, reason) {
    if (!child.stdin.writable) return false;
    const at = Date.now();
    const message = { type: "user", message: { role: "user", content: text } };
    try {
      child.stdin.write(JSON.stringify(message) + "\n");
    } catch {
      return false;
    }
    fs.writeSync(stdinFd, JSON.stringify({ ...message, t: at, kind }) + "\n");
    if (kind === "nudge") run.nudges.push({ at, reason });
    return true;
  }

  function killGroup(signal) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    }
  }

  function closeInput() {
    if (closed) return;
    closed = true;
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    // The CLI should exit on its own now; a hung one gets two warnings.
    closeTimer = setTimeout(() => {
      killGroup("SIGTERM");
      const later = setTimeout(() => killGroup("SIGKILL"), CAP_KILL_GRACE_MS);
      later.unref?.();
    }, CLOSE_GRACE_MS);
    closeTimer.unref?.();
  }

  function onCap() {
    run.capHit = true;
    console.log(`bench: cap reached after ${Math.round(capMs / 60_000)} min, stopping the run`);
    if (smokeChild) {
      try {
        process.kill(-smokeChild.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    killGroup("SIGTERM");
    const timer = setTimeout(() => killGroup("SIGKILL"), CAP_KILL_GRACE_MS);
    timer.unref?.();
  }

  async function busyForemanTasks() {
    const tasks = await foremanTasks();
    return tasks.filter((task) => sameProject(task.project, ws) && BUSY_STATES.includes(task.state)).map((task) => task.id);
  }

  async function unfinishedReason(smokePassed) {
    if (!smokePassed) return "the visible smoke test fails";
    if (run.arm === "F") {
      const busy = await busyForemanTasks();
      if (busy.length) return `the foreman builders are still working (${busy.join(", ")})`;
      return null;
    }
    const pending = tracker.pending();
    if (pending.length) return "the subagents it started have not reported back yet";
    return null;
  }

  async function handleTurnEnd() {
    if (closed) return;
    if (smoke || run.capHit) {
      closeInput();
      return;
    }
    const check = await runSmokeTest(ws, { onSpawn: (spawned) => (smokeChild = spawned) });
    run.smokeChecks.push({ at: check.at, passed: check.passed, durationMs: check.durationMs });
    if (check.passed) console.log(`bench: smoke check passed (${check.durationMs} ms)`);
    else console.log(`bench: smoke check failed (${check.durationMs} ms): ${check.error ?? "npm test failed"}`);
    if (!check.passed && check.tail) console.log(check.tail.split("\n").slice(-6).map((line) => `    ${line}`).join("\n"));
    const reason = await unfinishedReason(check.passed);
    if (reason && run.nudges.length < MAX_NUDGES) {
      if (writeStdin(A.nudgeText(reason), "nudge", reason)) {
        console.log(`bench: nudge ${run.nudges.length}/${MAX_NUDGES}: ${reason}`);
        return;
      }
    }
    closeInput();
  }

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      fs.writeSync(stderrFd, `[stdout not json] ${trimmed.slice(0, 2000)}\n`);
      return;
    }
    const at = Date.now();
    if (filter.keep(parsed)) fs.writeSync(streamFd, JSON.stringify({ ...parsed, t: at }) + "\n");

    if (parsed.type === "system" && parsed.subtype === "init") {
      run.sessionId = typeof parsed.session_id === "string" ? parsed.session_id : null;
      run.claudeVersion =
        typeof parsed.version === "string"
          ? parsed.version
          : typeof parsed.claude_code_version === "string"
            ? parsed.claude_code_version
            : null;
      init.apiKeySource = parsed.apiKeySource ?? null;
      init.model = parsed.model ?? null;
      init.permissionMode = parsed.permissionMode ?? null;
      init.skills = Array.isArray(parsed.skills) ? parsed.skills : [];
      init.mcp_servers = Array.isArray(parsed.mcp_servers) ? parsed.mcp_servers : [];
      init.tools = Array.isArray(parsed.tools) ? parsed.tools : [];
      return;
    }
    if (parsed.type === "rate_limit_event") {
      streamLimits = windowsFromEvent(parsed) ?? streamLimits;
      return;
    }
    if (parsed.type === "assistant" || parsed.type === "user") {
      tracker.add(parsed);
      return;
    }
    if (parsed.type === "result") {
      run.finalResultAt = at;
      resultCount += 1;
      chain = chain.then(handleTurnEnd).catch((err) => {
        console.error(`bench: turn handling failed: ${err.message}`);
      });
    }
  }

  child.stdin.on("error", () => {
    /* the CLI went away; the exit handler reports it */
  });
  let stdoutBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let cut = stdoutBuffer.indexOf("\n");
    while (cut >= 0) {
      const line = stdoutBuffer.slice(0, cut);
      stdoutBuffer = stdoutBuffer.slice(cut + 1);
      handleLine(line);
      cut = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    fs.writeSync(stderrFd, chunk);
  });
  let spawnFailed = false;
  child.on("error", (err) => {
    spawnFailed = true;
    console.error(`bench: could not start ${claudeBin}: ${err.message}`);
  });

  // The prompt goes in as the first user message; the clock starts here.
  writeStdin(prompt, "prompt", null);
  run.promptSentAt = Date.now();
  capTimer = setTimeout(onCap, capMs);

  const exit = await new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  if (capTimer) clearTimeout(capTimer);
  if (closeTimer) clearTimeout(closeTimer);
  if (stdoutBuffer.trim()) handleLine(stdoutBuffer);

  run.endedAt = Date.now();
  run.exitCode = typeof exit.code === "number" ? exit.code : null;
  await chain.catch(() => {});

  // ── after the process is gone ──
  if (!smoke) {
    const limitsAfter = await readLimits({
      bin: claudeBin,
      settings: config.settings,
      emptyMcp,
      cwd: ws,
      env: config.env,
      streamLimits,
    });
    writeJson(path.join(rawDir, "limits-after.json"), limitsAfter);
    for (const error of limitsAfter.errors) console.log(`bench: limits after: ${error}`);
  }

  if (run.arm === "F") {
    const C = await foremanCore();
    const mine = (await foremanTasks()).filter((task) => sameProject(task.project, ws));
    run.foremanTaskIds = mine.map((task) => task.id);
    await stopRunTasks(C, mine, "bench run ended");
    run.builderRoutes = {};
    for (const task of mine) {
      for (const entry of task.routes ?? []) {
        const key = entry.route ?? entry.model ?? "unknown";
        run.builderRoutes[key] = (run.builderRoutes[key] ?? 0) + 1;
      }
    }
    for (const task of mine) {
      try {
        fs.cpSync(C.taskDir(task.id), path.join(rawDir, "foreman-tasks", task.id), { recursive: true });
      } catch (err) {
        console.log(`bench: could not copy task ${task.id}: ${err.message}`);
      }
    }
  }

  if (!smoke) {
    const copied = copyTranscript(ws, run.sessionId, path.join(rawDir, "transcript"));
    if (!copied.copied.length) console.log(`bench: no session transcript found under ${copied.folder}`);
  }

  if (locked) {
    const { tampered } = locked.unlock();
    run.lockTampered = tampered;
    run.peeks = findPeeks(peekSources(rawDir), peekPatterns({ targets: run.locked, arm: run.arm }));
  }

  writeJson(path.join(rawDir, "run.json"), run);

  if (spawnFailed) process.exitCode = 1;

  if (smoke) {
    printSmokeReport({ run, init, rawDir });
    return;
  }

  const before = readJsonOrNull(path.join(rawDir, "limits-before.json"));
  const after = readJsonOrNull(path.join(rawDir, "limits-after.json"));
  console.log("");
  console.log(`bench: run ${run.id} (arm ${run.arm}${run.stretch ? ", stretch" : ""}${run.pilot ? ", pilot" : ""})`);
  if (run.finalResultAt) {
    console.log(`  wall        ${formatDuration(run.finalResultAt - run.promptSentAt)} to the last result, ${formatDuration(run.endedAt - run.promptSentAt)} to exit${run.capHit ? " (cap hit)" : ""}`);
  } else {
    console.log(`  wall        ${formatDuration(run.endedAt - run.promptSentAt)} to exit, no result${run.capHit ? " (cap hit)" : ""}`);
  }
  console.log(
    `  turns       ${resultCount} result${resultCount === 1 ? "" : "s"}${
      run.finalResultAt ? `, last at ${formatDuration(run.finalResultAt - run.promptSentAt)}` : ""
    }`,
  );
  console.log(`  exit        ${run.exitCode === null ? "killed" : run.exitCode}`);
  console.log(`  nudges      ${run.nudges.length}`);
  if (run.arm === "F") {
    const routes = Object.entries(run.builderRoutes ?? {}).map(([route, n]) => `${route} x${n}`).join(", ");
    console.log(`  builders    route ${run.builderRoute}; runs: ${routes || "none"}`);
  }
  const lastCheck = run.smokeChecks[run.smokeChecks.length - 1];
  console.log(`  smoke       ${run.smokeChecks.length} checks${lastCheck ? `, last ${lastCheck.passed ? "passed" : "failed"}` : ""}`);
  let windowResetSeen = false;
  const fiveBefore = before?.claude?.fiveHour?.pct;
  const fiveAfter = after?.claude?.fiveHour?.pct;
  if (typeof fiveBefore === "number" || typeof fiveAfter === "number") {
    // A window that started over during the run has no delta to show.
    const reset = windowReset(before?.claude?.fiveHour, after?.claude?.fiveHour);
    const delta = reset
      ? " (reset during run)"
      : typeof fiveBefore === "number" && typeof fiveAfter === "number"
        ? ` (${(fiveAfter - fiveBefore).toFixed(1)})`
        : "";
    console.log(`  claude 5h   ${fiveBefore ?? "-"}% -> ${fiveAfter ?? "-"}%${delta}`);
    if (reset) windowResetSeen = true;
  }
  const goBefore = before?.go?.rolling?.pct;
  const goAfter = after?.go?.rolling?.pct;
  if (typeof goBefore === "number" || typeof goAfter === "number") {
    console.log(`  go rolling  ${goBefore ?? "-"}% -> ${goAfter ?? "-"}%`);
  }
  const flags = [];
  if (run.capHit) flags.push("cap-hit");
  if (run.busyAtStart.length) flags.push(`busy-machine (${run.busyAtStart.join(", ")})`);
  if (run.lockTampered?.length) flags.push(`lock-tampered (${run.lockTampered.map((entry) => entry.path).join(", ")})`);
  if (run.peeks?.length) flags.push(`peeks ${run.peeks.length} (see raw/run.json)`);
  if (windowResetSeen) flags.push("window-reset");
  if (resultCount === 0) flags.push("no-final-result");
  if (flags.length) console.log(`  flags       ${flags.join(", ")}`);
  console.log(`  raw         ${rawDir}`);
  console.log(`run-id: ${run.id}`);
}

main().catch((err) => {
  console.error(`bench: ${err.message}`);
  process.exitCode = err.exitCode ?? 1;
});
