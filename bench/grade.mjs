#!/usr/bin/env node
// Quality grading for one benchmark run, plus the blind judge and the A/B
// playtest server for a pair. See docs/benchmark.md, "Quality grading", and
// docs/benchmark-ballast.md, "Grading".
//
//   node bench/grade.mjs run <runId> [--root <dir>] [--dist <dir>] [--stretch] [--task <name>]
//   node bench/grade.mjs judge <pairId> [--root <dir>]
//   node bench/grade.mjs judge-code <pairId> [--root <dir>] [--task ballast]
//   node bench/grade.mjs serve <pairId> [--root <dir>] [--port 4400]
import path from "node:path";
import { gradeBallastRun } from "./lib/grade/ballast.mjs";
import { judgeCodePair } from "./lib/grade/codejudge.mjs";
import { judgePair } from "./lib/grade/judge.mjs";
import { startPlaytestServer } from "./lib/grade/playtest.mjs";
import { gradeRun } from "./lib/grade/run.mjs";
import { benchRoot, readJsonIf } from "./lib/grade/util.mjs";
import { getTask } from "./lib/tasks.mjs";

const USAGE = `usage:
  node bench/grade.mjs run <runId> [--root <dir>] [--dist <dir>] [--stretch] [--task <name>]
  node bench/grade.mjs judge <pairId> [--root <dir>]
  node bench/grade.mjs judge-code <pairId> [--root <dir>] [--task ballast]
  node bench/grade.mjs serve <pairId> [--root <dir>] [--port 4400]`;

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stretch") {
      options.stretch = true;
      continue;
    }
    if (arg === "--root" || arg === "--dist" || arg === "--port" || arg === "--task") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      options[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    positional.push(arg);
  }
  return { options, positional };
}

// A run.json written before the task field existed means Shuttle.
function runTaskName(root, runId) {
  const raw = readJsonIf(path.join(root, "runs", runId, "raw", "run.json"));
  return raw?.task;
}

// The Ballast schedule names its pairs; serve must refuse those, not start a
// server that has nothing to show.
function isBallastPair(root, pairId) {
  let schedule;
  try {
    schedule = readJsonIf(path.join(root, "schedule-ballast.json"));
  } catch {
    return false;
  }
  return Boolean((schedule?.pairs ?? []).find((entry) => entry.id === pairId));
}

export async function main(argv = process.argv.slice(2)) {
  const { options, positional } = parseArgs(argv);
  const command = positional[0];
  const id = positional[1];
  if (!command || !id) throw new Error(`missing command or id\n${USAGE}`);
  if (options.task) getTask(options.task);
  const root = benchRoot(options.root);

  if (command === "run") {
    if (positional.length > 2) throw new Error(`unexpected argument ${positional[2]}`);
    const task = getTask(options.task ?? runTaskName(root, id) ?? "shuttle");
    if (task.grade === "ballast") {
      await gradeBallastRun({ root, runId: id, task });
      return;
    }
    await gradeRun({
      root,
      runId: id,
      dist: options.dist ? path.resolve(options.dist) : undefined,
      stretch: options.stretch,
    });
    return;
  }

  if (command === "judge") {
    if (options.task && options.task !== "shuttle") {
      throw new Error("judge is for shuttle; use judge-code for ballast");
    }
    await judgePair({ root, pairId: id });
    return;
  }

  if (command === "judge-code") {
    const task = getTask(options.task ?? "ballast");
    if (task.grade !== "ballast") {
      throw new Error("judge-code is for ballast; use judge for shuttle");
    }
    await judgeCodePair({ root, pairId: id, task });
    return;
  }

  if (command === "serve") {
    if (options.task === "ballast" || isBallastPair(root, id)) {
      throw new Error(`Ballast has no playtest; use "grade.mjs judge-code ${id}" for the code-review judge`);
    }
    const port = options.port === undefined ? 4400 : Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port ${options.port}`);
    const server = await startPlaytestServer({ root, pairId: id, port });
    console.log(`playtest for ${id}: ${server.url}`);
    console.log(`labels written to ${server.file}; Ctrl-C to stop`);
    // Keep the server alive until Ctrl-C.
    await new Promise(() => {});
    return;
  }

  throw new Error(`unknown command ${command}\n${USAGE}`);
}

main().catch((error) => {
  console.error(`grade: ${error.message}`);
  process.exitCode = 1;
});
