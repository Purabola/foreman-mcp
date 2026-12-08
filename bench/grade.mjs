#!/usr/bin/env node
// Quality grading for one benchmark run, plus the blind judge and the A/B
// playtest server for a pair. See docs/benchmark.md, "Quality grading".
//
//   node bench/grade.mjs run <runId> [--root <dir>] [--dist <dir>] [--stretch]
//   node bench/grade.mjs judge <pairId> [--root <dir>]
//   node bench/grade.mjs serve <pairId> [--root <dir>] [--port 4400]
import path from "node:path";
import { judgePair } from "./lib/grade/judge.mjs";
import { startPlaytestServer } from "./lib/grade/playtest.mjs";
import { gradeRun } from "./lib/grade/run.mjs";
import { benchRoot } from "./lib/grade/util.mjs";

const USAGE = `usage:
  node bench/grade.mjs run <runId> [--root <dir>] [--dist <dir>] [--stretch]
  node bench/grade.mjs judge <pairId> [--root <dir>]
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
    if (arg === "--root" || arg === "--dist" || arg === "--port") {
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

export async function main(argv = process.argv.slice(2)) {
  const { options, positional } = parseArgs(argv);
  const command = positional[0];
  const id = positional[1];
  if (!command || !id) throw new Error(`missing command or id\n${USAGE}`);
  const root = benchRoot(options.root);

  if (command === "run") {
    if (positional.length > 2) throw new Error(`unexpected argument ${positional[2]}`);
    await gradeRun({
      root,
      runId: id,
      dist: options.dist ? path.resolve(options.dist) : undefined,
      stretch: options.stretch,
    });
    return;
  }

  if (command === "judge") {
    await judgePair({ root, pairId: id });
    return;
  }

  if (command === "serve") {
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
