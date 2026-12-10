#!/usr/bin/env node
// Every task x model x rep of the builder bench, as child run.mjs processes.
//
//   node bench/builders/matrix.mjs [--tasks a,b] [--models deepseek,ember]
//        [--reps 2] [--parallel 4] [--root <dir>] [--dry-run] [--allow-peak]
//
// Resumes: a combination that already has a result.json is skipped.
// DeepSeek peak hours (src/core.js isDeepseekPeak): deepseek runs wait until
// the peak ends while the other models' runs go on; --allow-peak runs them
// anyway. Writes <root>/matrix.json with the plan and each job's status, and
// each child's output to <root>/logs/.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { MODELS, MODEL_KEYS, DEFAULT_MODELS, CORE_PATH, BUILDERS_DIR, parseArgs, listTasks, loadTask, benchRoot, latestResults, writeJson, stamp } from "./lib/common.mjs";
import { buildPlan, runMatrix } from "./lib/matrix.mjs";

const USAGE = "usage: node bench/builders/matrix.mjs [--tasks a,b] [--models deepseek,ember] [--reps 2] [--parallel 4] [--root dir] [--dry-run] [--allow-peak]";

async function main(argv) {
  const args = parseArgs(argv, { tasks: "list", models: "list", reps: "number", parallel: "number", root: "string", "dry-run": "bool", "allow-peak": "bool", help: "bool" });
  if (args.help) { console.log(USAGE); return 0; }
  const tasks = args.tasks || listTasks();
  if (!tasks.length) throw new Error("no tasks found");
  for (const t of tasks) loadTask(t); // fail early on a missing task
  const models = args.models || DEFAULT_MODELS;
  const unknown = models.filter((m) => !MODELS[m]);
  if (unknown.length) throw new Error(`unknown model key(s) ${unknown.join(", ")}; known: ${MODEL_KEYS.join(", ")}`);
  for (const m of models) if (!MODELS[m]) throw new Error(`unknown model ${m} (models: ${MODEL_KEYS.join(", ")})`);
  const reps = args.reps ?? 2;
  const parallel = args.parallel ?? 4;
  if (!(Number.isInteger(reps) && reps >= 1)) throw new Error("--reps must be a whole number from 1");
  if (!(Number.isInteger(parallel) && parallel >= 1)) throw new Error("--parallel must be a whole number from 1");
  const root = benchRoot(args.root);
  const allowPeak = Boolean(args["allow-peak"]);
  const C = await import(CORE_PATH);
  const isDone = (job) => latestResults(root).has(job.key);
  const jobs = buildPlan({ tasks, models, reps });

  if (args["dry-run"]) {
    const done = latestResults(root);
    const peak = C.isDeepseekPeak();
    console.log(`DRY RUN: ${jobs.length} combination(s), ${parallel} at once, root ${root}`);
    console.log(`DeepSeek peak now: ${peak ? `yes (until ${new Date(C.nextPeakChange()).toISOString()}); deepseek runs ${allowPeak ? "run anyway (--allow-peak)" : "would wait"}` : "no"}`);
    jobs.forEach((j, i) => {
      const status = done.has(j.key) ? "skip (has result.json)" : peak && !allowPeak && j.model === "deepseek" ? "wait (peak)" : "run";
      console.log(`${String(i + 1).padStart(3)}. ${j.task} ${j.model} r${j.rep}: ${status}`);
    });
    return 0;
  }

  const startedAt = new Date().toISOString();
  const logs = path.join(root, "logs");
  fs.mkdirSync(logs, { recursive: true });
  const children = new Set();
  const save = () => writeJson(path.join(root, "matrix.json"), {
    root, startedAt, updatedAt: new Date().toISOString(), pid: process.pid,
    options: { tasks, models, reps, parallel, allowPeak },
    peakNow: C.isDeepseekPeak(),
    jobs: jobs.map(({ task, model, rep, status, startedAt: s, endedAt, exitCode, log, error }) => ({ task, model, rep, status, startedAt: s, endedAt, exitCode, log, error })),
  });
  let stopping = false;
  const spawnJob = (job) => new Promise((resolve) => {
    if (stopping) { resolve({ code: null }); return; }
    job.log = path.join(logs, `${stamp()}-${job.task}-${job.model}-r${job.rep}.log`);
    const out = fs.openSync(job.log, "a");
    const child = spawn(process.execPath, [path.join(BUILDERS_DIR, "run.mjs"), "--task", job.task, "--model", job.model, "--rep", String(job.rep), "--root", root], {
      stdio: ["ignore", out, out], env: process.env,
    });
    children.add(child);
    child.on("close", (code) => { children.delete(child); fs.closeSync(out); resolve({ code }); });
    child.on("error", (e) => { children.delete(child); resolve({ code: null, error: e.message }); });
  });
  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    console.log(`matrix: ${sig}; stopping ${children.size} run(s) (each stops its foreman task)`);
    for (const c of children) { try { c.kill("SIGTERM"); } catch {} }
    const wait = setInterval(() => { if (!children.size) { clearInterval(wait); save(); process.exit(130); } }, 500);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  await runMatrix({
    jobs, parallel, allowPeak, isDone, spawnJob,
    isPeak: () => C.isDeepseekPeak(),
    peakEndsAt: () => C.nextPeakChange(),
    log: (line) => console.log(`matrix: ${line}`),
    onUpdate: () => { if (!stopping) save(); },
  });
  const by = (s) => jobs.filter((j) => j.status === s).length;
  console.log(`matrix: finished: ${by("done")} done, ${by("failed")} failed, ${by("skipped")} skipped. Status in ${path.join(root, "matrix.json")}`);
  return by("failed") ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code ?? 0), (e) => {
  console.error(`matrix.mjs: ${e.message}`);
  process.exit(1);
});
