#!/usr/bin/env node
// Turn one run's raw logs into metrics.json. See docs/benchmark.md ("What is
// measured") for what each number means and the shared spec for the layouts.
//
//   node bench/collect.mjs [--root <dir>] [--run <runId>] [--prices <file>] [--task <name>]
//
// Without --run it collects every run under <root>/runs that has raw/run.json
// and is a real benchmark run: a dry run or a smoke (launch-check) run is
// skipped, and both are only collected when named with --run. --task narrows
// that to one task (shuttle or ballast); without it every task is collected.
// All the arithmetic lives in lib/metrics.mjs; this file only reads files,
// reports missing pieces as nulls plus a flag, and writes runs/<id>/metrics.json.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { buildMetrics } from "./lib/metrics.mjs";
import { getTask } from "./lib/tasks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.join(os.homedir(), "foreman-bench");
const DEFAULT_PRICES = path.join(HERE, "prices.json");

function usage(message) {
  if (message) process.stderr.write(`collect: ${message}\n`);
  process.stderr.write("usage: node bench/collect.mjs [--root <dir>] [--run <runId>] [--prices <file>] [--task shuttle|ballast]\n");
  process.exit(2);
}

function parseArgs(argv) {
  const args = {
    root: process.env.BENCH_ROOT || DEFAULT_ROOT,
    run: null,
    prices: process.env.BENCH_PRICES || DEFAULT_PRICES,
    task: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) usage(`${arg} needs a value`);
      return value;
    };
    if (arg === "--root") args.root = path.resolve(next());
    else if (arg === "--run") args.run = next();
    else if (arg === "--prices") args.prices = path.resolve(next());
    else if (arg === "--task") args.task = next();
    else if (arg === "--help" || arg === "-h") usage();
    else usage(`unknown argument ${arg}`);
  }
  return args;
}

// A missing file is normal (an optional part of the run); anything else is an
// input problem worth a non-zero exit.
function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
}

function readJSON(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`cannot parse ${file}: ${e.message}`);
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw new Error(`cannot list ${dir}: ${e.message}`);
  }
}

// One foreman task folder as copied into raw/foreman-tasks/<id>/.
function readForemanTask(dir) {
  const meta = readJSON(path.join(dir, "meta.json")) ?? {};
  const questions = listDir(path.join(dir, "questions"))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name);
  return {
    id: path.basename(dir),
    meta,
    eventsText: readText(path.join(dir, "events.jsonl")) ?? "",
    questions,
    retries: typeof meta.autoRetries === "number" ? meta.autoRetries : 0,
  };
}

function readRun(runDir, prices) {
  const run = readJSON(path.join(runDir, "raw", "run.json"));
  if (!run) return null;
  const tasksDir = path.join(runDir, "raw", "foreman-tasks");
  const foremanTasks = listDir(tasksDir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => readForemanTask(path.join(tasksDir, entry.name)));
  const subagentDir = path.join(runDir, "raw", "transcript", "subagents");
  const transcripts = listDir(subagentDir)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => ({
      file: path.join(subagentDir, entry.name),
      text: readText(path.join(subagentDir, entry.name)) ?? "",
    }));
  const metrics = buildMetrics({
    run,
    streamText: readText(path.join(runDir, "raw", "stream.jsonl")) ?? "",
    limitsBefore: readJSON(path.join(runDir, "raw", "limits-before.json")),
    limitsAfter: readJSON(path.join(runDir, "raw", "limits-after.json")),
    foremanTasks,
    transcripts,
    prices,
  });
  fs.writeFileSync(path.join(runDir, "metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
  return metrics;
}

function summary(metrics) {
  const wall = metrics.wall.ms === null ? "no wall" : `${(metrics.wall.ms / 60000).toFixed(1)}m`;
  const cost = metrics.totals.costUsd === null ? "no cost" : `$${metrics.totals.costUsd.toFixed(2)}`;
  const flags = metrics.flags.length ? ` [${metrics.flags.join(", ")}]` : "";
  const task = metrics.task === "shuttle" ? "" : ` ${metrics.task}`;
  return `${metrics.id}: ${metrics.arm}${task} ${wall} ${cost}${flags}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  // Validate the task name before touching any run, so a typo fails loudly.
  const task = args.task ? getTask(args.task).name : null;
  const prices = readJSON(args.prices);
  if (!prices) throw new Error(`no price table at ${args.prices}`);
  const runsDir = path.join(args.root, "runs");
  const ids = args.run
    ? [args.run]
    : listDir(runsDir)
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
  if (args.run && !fs.existsSync(path.join(runsDir, args.run))) {
    throw new Error(`no run ${args.run} under ${runsDir}`);
  }
  let done = 0;
  for (const id of ids) {
    const runDir = path.join(runsDir, id);
    const run = readJSON(path.join(runDir, "raw", "run.json"));
    if (!run) {
      if (args.run) throw new Error(`no readable raw/run.json for run ${id}`);
      continue;
    }
    // The task filter comes before the dry/smoke rule: it is a property of the
    // run, not of how it was asked for.
    const runTask = typeof run.task === "string" && run.task ? run.task : "shuttle";
    if (task !== null && runTask !== task) continue;
    if ((run.dryRun === true || run.smoke === true) && !args.run) continue;
    const metrics = readRun(runDir, prices);
    if (!metrics) continue;
    process.stdout.write(summary(metrics) + "\n");
    done += 1;
  }
  if (done === 0) {
    process.stdout.write(`no ${task === null ? "" : `${task} `}runs to collect under ${runsDir}\n`);
  }
}

try {
  main();
} catch (e) {
  process.stderr.write(`collect: ${e.message}\n`);
  process.exit(1);
}
