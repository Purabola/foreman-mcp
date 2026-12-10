#!/usr/bin/env node
// One builder-bench run: a fresh project from the task's start/, one foreman
// build task on the pinned model, auto-answers to builder questions, a time
// cap, then the hidden checks, the task's own test command and the metrics.
//
//   node bench/builders/run.mjs --task <name> --model <deepseek|ember>
//        [--rep <n>] [--root <dir>] [--dry-run] [--cap-min <minutes>]
//
// FOREMAN_MODEL is set from --model before src/core.js is imported, because
// core.js reads it for every builder run it starts. FOREMAN_HOME is left alone
// so the user's dashboard shows the runs.
//
// This process never calls C.sweepExits() or C.scheduleQueue(): those act on
// every task in the foreman home, and with FOREMAN_MODEL pinned here they
// would start or restart the user's own tasks on the bench model. It starts
// its own task with C.startTask() and settles only that task and its visual
// review critics (sweepOwn below).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  MODELS, MODEL_KEYS, NO_ARCHITECT, CORE_PATH, OPS_PATH, REVIEW_PATH,
  parseArgs, loadTask, benchRoot, capMinutes, runIdFor, writeJson, readJson, git, runProc, sleep, round,
} from "./lib/common.mjs";
import { depsHash, cacheDirFor, ensureInstall, setupProject, strayFiles } from "./lib/setup.mjs";
import { eventMetrics, emptyTokens, addTokens, outTokPerMin, watchdogKills, testFileChanges } from "./lib/metrics.mjs";

const POLL_MS = Number(process.env.BENCH_BUILDERS_POLL_MS) > 0 ? Number(process.env.BENCH_BUILDERS_POLL_MS) : 2000;
const HIDDEN_TIMEOUT_MS = Number(process.env.BENCH_BUILDERS_HIDDEN_TIMEOUT_MS) || 4 * 60_000;
const TEST_TIMEOUT_MS = Number(process.env.BENCH_BUILDERS_TEST_TIMEOUT_MS) || 3 * 60_000;
const TERMINAL = new Set(["done", "stopped", "failed", "merged", "discarded"]);
const USAGE = "usage: node bench/builders/run.mjs --task <name> --model <deepseek|ember> [--rep n] [--root dir] [--dry-run] [--cap-min m]";

// The fields foreman's task gets, as a planner would pass them.
function taskFields(task, project) {
  const fields = {
    title: task.title, spec: task.spec, files: task.files, test_cmd: task.test_cmd, mode: "build", project,
    kind: task.kind, skills: task.skills,
  };
  if (typeof task.visual_review === "boolean") fields.visual_review = task.visual_review;
  if (Array.isArray(task.review_states)) fields.review_states = task.review_states;
  return fields;
}

async function main(argv) {
  const args = parseArgs(argv, { task: "string", model: "string", rep: "number", root: "string", "dry-run": "bool", "cap-min": "number", help: "bool" });
  if (args.help) { console.log(USAGE); return 0; }
  if (!args.task || !args.model) throw new Error(USAGE);
  if (!MODELS[args.model]) throw new Error(`--model must be one of ${MODEL_KEYS.join(", ")}, not ${args.model}`);
  const rep = args.rep ?? 1;
  if (!(Number.isInteger(rep) && rep >= 1)) throw new Error("--rep must be a whole number from 1");
  const task = loadTask(args.task);
  const foremanModel = MODELS[args.model];
  process.env.FOREMAN_MODEL = foremanModel;
  const root = benchRoot(args.root);
  const runId = runIdFor(task.name, args.model, rep);
  const runDir = path.join(root, "runs", runId);
  const capMin = args["cap-min"] ?? capMinutes(task);
  const deps = task.install ? depsHash(task.startDir, task.install) : null;

  if (args["dry-run"]) {
    printDryRun({ task, args, rep, root, runId, runDir, capMin, deps, foremanModel });
    return 0;
  }
  return run({ task, model: args.model, foremanModel, rep, root, runId, runDir, capMin });
}

function printDryRun({ task, args, rep, root, runId, runDir, capMin, deps, foremanModel }) {
  const fields = taskFields(task, path.join(runDir, "project"));
  const variant = process.env.FOREMAN_BUILDER_VARIANT ?? "high";
  const lines = [
    `DRY RUN ${runId} (nothing is created)`,
    "",
    `run folder: ${runDir}`,
    "project setup:",
    `  copy ${task.startDir} -> ${path.join(runDir, "project")} (start/ only; never reference/ or hidden/; node_modules, .build, .git skipped)`,
    "  git init -b main; .foreman/ and dependency folders git-excluded; one commit \"start\"",
    task.install
      ? `  dependencies: "${task.install}" once in ${cacheDirFor(root, task, deps.hash)} (key: ${deps.keyFiles.join(", ") || "install command only"}), node_modules folders cloned into project/`
      : "  dependencies: none (install is null)",
    "",
    "foreman task:",
    ...Object.entries({ ...fields, spec: `${task.spec.length} chars, first line: ${task.spec.split("\n").find(Boolean) ?? ""}` })
      .map(([k, v]) => `  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`),
    "",
    "env:",
    `  FOREMAN_MODEL=${foremanModel} (builder runs as ${variant && !foremanModel.includes("#") ? `${foremanModel}#${variant}` : foremanModel})`,
    `  FOREMAN_HOME=${process.env.FOREMAN_HOME || `${path.join(os.homedir(), ".foreman")} (default)`}`,
    `  FOREMAN_OPENCODE=${process.env.FOREMAN_OPENCODE || "(newest installed OpenCode CLI)"}`,
    "",
    `model key: ${args.model}, rep: ${rep}, cap: ${capMin} min (expectedMinutes ${task.expectedMinutes}), poll every ${POLL_MS / 1000} s`,
    `hidden checks: ${task.hiddenRun}${fs.existsSync(task.hiddenRun) ? "" : " (MISSING)"} (timeout ${HIDDEN_TIMEOUT_MS / 60000} min)`,
    `own tests: ${task.test_cmd || "(none)"} (timeout ${TEST_TIMEOUT_MS / 60000} min)`,
    `judge: ${task.judge ?? "none"}`,
  ];
  console.log(lines.join("\n"));
}

async function run({ task, model, foremanModel, rep, root, runId, runDir, capMin }) {
  fs.mkdirSync(runDir, { recursive: true });
  const say = (line) => {
    console.log(`[${runId}] ${line}`);
    fs.appendFileSync(path.join(runDir, "run.log"), `${new Date().toISOString()} ${line}\n`);
  };
  const createdAt = new Date().toISOString();
  const base = { runId, task: task.name, model, foremanModel, rep, createdAt, capMin };
  writeJson(path.join(runDir, "run.json"), { ...base, status: "setup", pid: process.pid });

  const cacheDir = await ensureInstall(task, root, { log: say });
  const projectPath = path.join(runDir, "project");
  const setup = setupProject({ task, project: projectPath, cacheDir });
  const project = fs.realpathSync(projectPath); // lsof reports real paths
  say(`project ready at ${project}${setup.deps.length ? ` (deps: ${setup.deps.join(", ")})` : ""}`);

  const C = await import(CORE_PATH);
  const ops = await import(OPS_PATH);
  const RV = await import(REVIEW_PATH);
  // The pin travels with the task, so a retry started by another foreman
  // process (the dashboard, a planner) keeps this run's model.
  const id = C.createTask({ ...taskFields(task, project), model: foremanModel });
  say(`foreman task ${id} (FOREMAN_MODEL=${foremanModel}, home ${C.HOME})`);
  writeJson(path.join(runDir, "run.json"), { ...base, status: "running", pid: process.pid, taskId: id });

  let aborted = null;
  const onSignal = (sig) => { aborted = sig; };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let startError = null;
  try { C.startTask(id); }
  catch (e) {
    startError = String(e.message || e).slice(0, 500);
    C.setMeta(id, { state: "failed", waiting: startError });
    say(`start failed: ${startError}`);
  }
  const t0 = Date.now();
  const questions = [];
  const asked = new Set();
  const answerOpen = async () => {
    const qd = path.join(C.taskDir(id), "questions");
    let files = [];
    try { files = fs.readdirSync(qd).filter((f) => f.endsWith(".json")).sort(); } catch { return; }
    for (const f of files) {
      const qid = f.slice(0, -5);
      if (asked.has(qid) || fs.existsSync(path.join(C.taskDir(id), "answers", f))) continue;
      const q = readJson(path.join(qd, f), {});
      await ops.answer({ task: id, questionId: qid, text: NO_ARCHITECT, by: "BENCH" });
      asked.add(qid);
      questions.push({ qid, question: q.question ?? null, options: q.options ?? [], my_default: q.my_default ?? null, askedAt: q.t ?? null, answeredAt: new Date().toISOString() });
      say(`answered question ${qid}: ${String(q.question || "").slice(0, 160)}`);
    }
  };

  let capHit = false;
  while (!startError) {
    await sweepOwn(C, id);
    await answerOpen();
    const m = C.meta(id);
    if (TERMINAL.has(m.state)) break;
    if (aborted || Date.now() - t0 >= capMin * 60_000) {
      if (!aborted) capHit = true;
      const why = aborted ? `bench run aborted (${aborted})` : `bench cap (${capMin} min)`;
      say(`${why}: stopping ${id} (state ${m.state})`);
      await stopOwn(C, RV, id, why);
      await sweepOwn(C, id);
      break;
    }
    await sleep(POLL_MS);
  }
  const endedAt = new Date().toISOString();
  if (aborted) {
    writeJson(path.join(runDir, "run.json"), { ...base, status: "aborted", taskId: id, endedAt });
    say("aborted; no result.json written, so a matrix resume runs it again");
    return 130;
  }

  C.commitWorktree(id);
  const m = C.meta(id);
  const wt = m.branch && m.cwd && fs.existsSync(m.cwd) ? m.cwd : null;
  say(`builder finished: ${m.state}${capHit ? " (cap hit)" : ""}; checking`);

  let diff = "", nameStatus = "";
  if (m.branch && m.base) {
    try { diff = git(project, "diff", `${m.base}..${m.branch}`); } catch (e) { say(`diff failed: ${e.message}`); }
    try { nameStatus = git(project, "diff", "--name-status", `${m.base}..${m.branch}`); } catch {}
  }
  fs.writeFileSync(path.join(runDir, "diff.patch"), diff ? `${diff}\n` : "");
  const changedFiles = nameStatus.split("\n").filter(Boolean).map((l) => l.split("\t").at(-1));

  const hidden = await runHidden(task, wt, runDir);
  say(`hidden: ${hidden.passed ?? "?"}/${hidden.total ?? "?"}${hidden.error ? ` (${hidden.error})` : ""}`);
  const testCmd = await runTestCmd(task, wt, runDir);
  say(`own tests: ${testCmd.cmd ? (testCmd.passed ? "pass" : "FAIL") : "none"}`);

  const ev = eventMetrics(path.join(C.taskDir(id), "events.jsonl"));
  const critics = (m.review?.critics || []).map((cid) => ({ id: cid, ...pick(C.meta(cid) || {}, ["state", "verdict", "model"]), ...pickMetrics(eventMetrics(path.join(C.taskDir(cid), "events.jsonl"))) }));
  const criticTokens = critics.reduce((t, c) => addTokens(t, c.tokens), emptyTokens());
  const criticCost = critics.reduce((s, c) => s + c.cost, 0);
  const startedAt = m.started || new Date(t0).toISOString();
  const wallMin = round((Date.parse(endedAt) - Date.parse(startedAt)) / 60000, 3);
  const totalTokens = addTokens(addTokens(emptyTokens(), ev.tokens), criticTokens);
  const done = readJson(path.join(C.taskDir(id), "done.json"));
  const kills = watchdogKills(C.LOG, id);
  const stray = strayFiles(project, setup.deps, setup.baseline);
  const routes = [...(m.routes || []), ...critics.map((c) => ({ model: c.model, critic: c.id }))];
  const foreignRuns = routes.filter((r) => r.model && r.model.split("#")[0] !== foremanModel);

  const result = {
    ...base,
    taskId: id,
    taskTitle: task.title,
    kind: task.kind,
    judge: task.judge,
    expectedMinutes: task.expectedMinutes,
    startedAt, endedAt, wallMin, capHit,
    state: m.state, stopReason: m.stopReason ?? null, startError,
    project, worktree: m.cwd ?? null, branch: m.branch ?? null, base: m.base ?? null,
    deps: setup.deps,
    metrics: {
      steps: ev.steps, toolCalls: ev.toolCalls, toolsByName: ev.toolsByName, toolErrors: ev.toolErrors,
      toolErrorsByName: ev.toolErrorsByName, toolSeconds: ev.toolSeconds, runErrors: ev.runErrors,
      tokens: ev.tokens, cost: ev.cost, firstEventAt: ev.firstEventAt, lastEventAt: ev.lastEventAt,
      critic: { runs: critics.length, tokens: criticTokens, cost: round(criticCost, 6) },
      total: { tokens: totalTokens, cost: round(ev.cost + criticCost, 6) },
      outTokPerMin: outTokPerMin(totalTokens, wallMin),
    },
    questions: { count: questions.length, answer: NO_ARCHITECT, items: questions },
    watchdogKills: { count: kills.length, items: kills },
    strayFiles: { count: stray.length, items: stray },
    hidden,
    testCmd,
    testFiles: testFileChanges(nameStatus),
    changedFiles,
    review: m.review ? { status: m.review.status, round: m.review.round, outcome: m.review.outcome ?? null, verdicts: (m.review.history || []).filter((h) => h.type === "critic").map((h) => h.verdict ?? `failed: ${h.failed}`) } : null,
    routes, foreignRuns,
    done: done ? { summary: done.summary ?? "", risks: done.risks ?? "", artifacts: done.artifacts ?? [] } : null,
  };
  writeJson(path.join(runDir, "result.json"), result);
  writeJson(path.join(runDir, "run.json"), { ...base, status: "finished", taskId: id, endedAt });
  say(`result: ${path.join(runDir, "result.json")} (${wallMin} min, $${result.metrics.total.cost}, ${questions.length} question(s), ${stray.length} stray file(s))`);
  if (foreignRuns.length) say(`WARNING: ${foreignRuns.length} builder/critic run(s) used another model (another foreman process settled this task): ${foreignRuns.map((r) => r.model).join(", ")}`);
  return 0;
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const pickMetrics = (e) => ({ steps: e.steps, toolCalls: e.toolCalls, tokens: e.tokens, cost: e.cost });

// Critic tasks of this builder task (src/review.js names them crit_<id>_r<round>_<attempt>).
function ownCritics(C, id) {
  let names = [];
  try { names = fs.readdirSync(C.CRITICS).filter((n) => n.startsWith(`crit_${id}_`)); } catch { return []; }
  return names.map(C.meta).filter(Boolean);
}

// sweepExits for this task only: the long-command watchdog, the builder's
// exit, and its critics' exits and 4-minute limit.
async function sweepOwn(C, id) {
  const m = C.meta(id);
  if (!m) return;
  try { C.killLongCommands([m]); } catch { /* lsof missing: no watchdog */ }
  if (m.state === "running" && !m.exitReported && fs.existsSync(path.join(C.taskDir(id), "exit"))) C.settleExit(m);
  for (const c of ownCritics(C, id)) {
    if (c.state !== "running" || c.exitReported) continue;
    if (fs.existsSync(path.join(C.taskDir(c.id), "exit"))) { C.settleExit(c); continue; }
    const since = Date.parse(c.runStarted || c.created);
    if (Number(c.max_minutes) > 0 && Date.now() - since > c.max_minutes * 60_000) await C.stopTask(c.id, `time limit (${c.max_minutes} min)`, 1000);
  }
}

async function stopOwn(C, RV, id, why) {
  const m = C.meta(id);
  if (m.state === "running") await C.stopTask(id, why);
  else if (m.state === "reviewing") await RV.cancelReview(id, why, "stopped");
  else if (!TERMINAL.has(m.state)) C.setMeta(id, { state: "stopped", stopReason: why });
}

async function runHidden(task, wt, runDir) {
  if (!fs.existsSync(task.hiddenRun)) return { error: "task has no hidden/run.mjs" };
  if (!wt) return { error: "no worktree to check" };
  const out = path.join(runDir, "hidden.json");
  const shots = path.join(runDir, "shots");
  fs.mkdirSync(shots, { recursive: true });
  fs.rmSync(out, { force: true });
  const res = await runProc(process.execPath, [task.hiddenRun, "--ws", wt, "--out", out, "--shots", shots], {
    cwd: path.dirname(task.hiddenRun), timeoutMs: HIDDEN_TIMEOUT_MS, logFile: path.join(runDir, "hidden.log"),
  });
  const h = readJson(out);
  const meta = { exitCode: res.code, timedOut: res.timedOut, durationMs: res.durationMs };
  if (!h) return { ...meta, error: res.timedOut ? "hidden checks timed out" : `hidden checks wrote no result (exit ${res.code})`, tail: res.tail.slice(-1000) };
  const groups = {};
  for (const t of h.tests || []) {
    const g = (groups[t.group || "other"] ||= { total: 0, passed: 0 });
    g.total += 1;
    if (t.status === "passed") g.passed += 1;
  }
  const total = Number(h.total) || (h.tests || []).length;
  const passed = Number(h.passed) || (h.tests || []).filter((t) => t.status === "passed").length;
  return {
    ...meta, total, passed, failed: total - passed, passRate: total ? round(passed / total, 4) : 0,
    buildOk: h.buildOk ?? null, groups, shots: h.shots || [],
    failedTests: (h.tests || []).filter((t) => t.status !== "passed").map((t) => ({ id: t.id, title: t.title, group: t.group, error: String(t.error ?? "").slice(0, 300) })),
  };
}

async function runTestCmd(task, wt, runDir) {
  if (!task.test_cmd) return { cmd: null, passed: null };
  if (!wt) return { cmd: task.test_cmd, passed: false, error: "no worktree" };
  const env = { ...process.env, CI: "1" };
  delete env.NODE_TEST_CONTEXT; // set when this harness itself runs under node --test
  const res = await runProc(task.test_cmd, [], {
    cwd: wt, shell: true, timeoutMs: TEST_TIMEOUT_MS, logFile: path.join(runDir, "test.log"), env,
  });
  return { cmd: task.test_cmd, passed: res.code === 0 && !res.timedOut, exitCode: res.code, timedOut: res.timedOut, durationMs: res.durationMs, tail: res.tail.slice(-1500) };
}

main(process.argv.slice(2)).then((code) => process.exit(code ?? 0), (e) => {
  console.error(`run.mjs: ${e.message}`);
  process.exit(e.exitCode || 1);
});
