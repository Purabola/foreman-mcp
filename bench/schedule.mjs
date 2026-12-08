#!/usr/bin/env node
// Pilot, then interleaved pairs: one run at a time, the order inside each pair
// set by a seeded coin flip, and the Claude 5-hour window respected.
//
//   node bench/schedule.mjs pilot [--dry-run] [--root <dir>] [--claude-bin <path>]
//   node bench/schedule.mjs pairs [--n 5] [--stretch] [--seed <n>] [--dry-run]
//                                 [--root <dir>] [--cap-min 35] [--claude-bin <path>]
//
// State lives in <root>/schedule.json, so a stopped schedule continues where it
// left off.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { probeClaudeLimits, fiveHourPct, describeReset, HEADROOM_PCT } from "./lib/limits.mjs";
import { armEnv } from "./lib/arms.mjs";
import { writeSpawnConfig, skillsFromEnv } from "../web/server/opus.ts";

const PILOT_ID = "pair-00";
const WAIT_BUFFER_MS = 2 * 60_000;
const SPREAD_PCT = 95;

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {
    mode: null,
    n: 5,
    seed: null,
    stretch: false,
    dryRun: false,
    root: null,
    capMin: 35,
    claudeBin: null,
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
    if (arg === "--n") out.n = Number(value());
    else if (arg === "--seed") out.seed = Number(value());
    else if (arg === "--stretch") out.stretch = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--root") out.root = value();
    else if (arg === "--cap-min") out.capMin = Number(value());
    else if (arg === "--claude-bin") out.claudeBin = value();
    else if (arg.startsWith("-")) throw new Error(`unknown flag ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error("usage: node bench/schedule.mjs <pilot|pairs> [options]");
  out.mode = positional[0];
  if (out.mode !== "pilot" && out.mode !== "pairs") throw new Error("the mode must be pilot or pairs");
  if (!Number.isInteger(out.n) || out.n <= 0) throw new Error("--n must be a positive number of pairs");
  if (out.seed !== null && !Number.isFinite(out.seed)) throw new Error("--seed must be a number");
  if (!Number.isFinite(out.capMin) || out.capMin <= 0) throw new Error("--cap-min must be a positive number of minutes");
  return out;
}

function resolveRoot(given) {
  if (given) return path.resolve(given);
  const fromEnv = process.env.BENCH_ROOT?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), "foreman-bench");
}

// A seeded coin flip per pair: same seed, same order, on every machine.
function hash(seed, n) {
  let h = (seed >>> 0) ^ Math.imul(n + 1, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function orderFor(seed, index) {
  return hash(seed, index) % 2 === 0 ? ["F", "C"] : ["C", "F"];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── state ──

function stateFile(root) {
  return path.join(root, "schedule.json");
}

function readState(root) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(root), "utf8"));
  } catch {
    return null;
  }
}

function writeState(root, state) {
  fs.mkdirSync(root, { recursive: true });
  const file = stateFile(root);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

function nextPairId(state) {
  const used = new Set(state.pairs.map((pair) => pair.id));
  for (let n = 1; ; n += 1) {
    const id = `pair-${String(n).padStart(2, "0")}`;
    if (!used.has(id)) return id;
  }
}

function newPair(state, { pilot }) {
  const id = pilot ? PILOT_ID : nextPairId(state);
  if (state.pairs.some((pair) => pair.id === id)) return state.pairs.find((pair) => pair.id === id);
  const pair = { id, pilot, order: orderFor(state.seed, state.pairs.length), runs: { F: null, C: null } };
  state.pairs.push(pair);
  return pair;
}

function ensureState(root, { seed, mode, n }) {
  const existing = readState(root);
  const state = existing ?? { seed: seed ?? Math.floor(Math.random() * 2 ** 31), pairs: [] };
  if (seed !== null && !existing) state.seed = seed;
  if (mode === "pilot") {
    newPair(state, { pilot: true });
  } else {
    for (let i = 0; i < n; i += 1) newPair(state, { pilot: false });
  }
  return state;
}

// ── the Claude window rule ──

// The pre-run probe uses the same slim settings and pinned Anthropic env as a
// run, so it reads the subscription's windows and nothing else.
function probeSetup(root) {
  const dir = path.join(root, "probe");
  const config = writeSpawnConfig(dir, os.homedir(), skillsFromEnv());
  const emptyMcp = path.join(dir, "empty-mcp.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(emptyMcp, JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  return { settings: config.settings, emptyMcp, env: armEnv("C") };
}

async function claudeWindow({ root, claudeBin }) {
  const setup = probeSetup(root);
  return probeClaudeLimits({
    bin: claudeBin,
    settings: setup.settings,
    emptyMcp: setup.emptyMcp,
    cwd: root,
    env: setup.env,
  });
}

async function waitForReset(windows, reason) {
  const resetsAt = windows?.fiveHour?.resetsAt;
  if (typeof resetsAt !== "number") {
    throw new Error(`${reason}, and the reset time is unknown; run again later`);
  }
  let target = resetsAt + WAIT_BUFFER_MS;
  if (target <= Date.now()) target = Date.now() + 60_000;
  console.log(`bench: waiting for the claude five-hour reset at ${new Date(target).toLocaleString()} (${reason})`);
  while (Date.now() < target) {
    const left = target - Date.now();
    console.log(`  ${new Date().toLocaleTimeString()}  ${Math.ceil(left / 60_000)} min left`);
    await sleep(Math.min(5 * 60_000, left));
  }
}

// Five-hour points the last finished pair used, from its own limit files.
function pairDeltaPct(root, pair) {
  let delta = null;
  for (const arm of ["F", "C"]) {
    const id = pair.runs[arm];
    if (!id) continue;
    const before = readJsonOrNull(path.join(root, "runs", id, "raw", "limits-before.json"));
    const after = readJsonOrNull(path.join(root, "runs", id, "raw", "limits-after.json"));
    const a = before?.claude?.fiveHour?.pct;
    const b = after?.claude?.fiveHour?.pct;
    if (typeof a !== "number" || typeof b !== "number") continue;
    const used = b - a;
    if (typeof used === "number" && (delta === null || used > delta)) delta = used;
  }
  return delta;
}

function lastFinishedPair(state, beforeIndex) {
  for (let i = beforeIndex - 1; i >= 0; i -= 1) {
    const pair = state.pairs[i];
    if (pair.runs.F && pair.runs.C) return pair;
  }
  return null;
}

// ── child processes ──

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function runChild(args, { onLine, echo = true } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: path.dirname(HERE), env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    const flush = (chunk, out) => {
      buffer += chunk;
      let cut = buffer.indexOf("\n");
      while (cut >= 0) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        if (echo) out(line);
        if (onLine) onLine(line);
        cut = buffer.indexOf("\n");
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => flush(chunk, (line) => console.log(line)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => flush(chunk, (line) => console.error(line)));
    child.on("error", (err) => {
      console.error(`bench: could not run node: ${err.message}`);
      resolve({ code: 1, spawnFailed: true });
    });
    child.on("close", (code) => resolve({ code, spawnFailed: false }));
  });
}

// ── the two commands another builder owns ──

async function afterRun(root, id) {
  for (const [script, args] of [
    ["collect.mjs", ["--root", root, "--run", id]],
    ["grade.mjs", ["run", id, "--root", root]],
  ]) {
    const file = path.join(HERE, script);
    if (!fs.existsSync(file)) {
      console.warn(`bench: warning: bench/${script} does not exist yet; skipped for ${id}`);
      continue;
    }
    const { code } = await runChild([file, ...args]);
    if (code !== 0) console.warn(`bench: warning: node bench/${script} ${args.join(" ")} exited ${code}`);
  }
}

async function judgePair(root, pairId) {
  const file = path.join(HERE, "grade.mjs");
  if (!fs.existsSync(file)) {
    console.warn(`bench: warning: bench/grade.mjs does not exist yet; skipped the judge for ${pairId}`);
    return;
  }
  const { code } = await runChild([file, "judge", pairId, "--root", root]);
  if (code !== 0) console.warn(`bench: warning: the judge for ${pairId} exited ${code}`);
}

// ── one arm of one pair ──

function runArgs({ arm, root, stretch, pilot, capMin, claudeBin }) {
  const args = [path.join(HERE, "run.mjs"), arm, "--root", root, "--cap-min", String(capMin)];
  if (stretch) args.push("--stretch");
  if (pilot) args.push("--pilot");
  if (claudeBin) args.push("--claude-bin", claudeBin);
  return args;
}

async function runArm(options, { pair, arm }) {
  const args = runArgs({ ...options, arm, pilot: Boolean(pair.pilot) });
  console.log(`bench: ${pair.id}: running arm ${arm}`);
  let id = null;
  for (let attempt = 0; attempt < 3 && !id; attempt += 1) {
    const result = await runChild(args, {
      onLine: (line) => {
        const match = /^run-id: (\S+)$/.exec(line);
        if (match) id = match[1];
      },
    });
    if (id) break;
    if (result.code === 3) {
      // Headroom refusal: wait for the reset, then try the same run again.
      const probe = await claudeWindow({ root: options.root, claudeBin: options.claudeBin });
      await waitForReset(probe.windows, "the five-hour window is still above the headroom");
      continue;
    }
    throw new Error(`bench: arm ${arm} of ${pair.id} ended without a run id (exit ${result.code})`);
  }
  if (!id) throw new Error(`bench: arm ${arm} of ${pair.id} did not produce a run id`);
  return id;
}

// ── the dry run plan ──

function printPlan(state, options, mode) {
  console.log(`bench: schedule ${mode}, seed ${state.seed}, root ${options.root}${options.stretch ? ", stretch" : ""}${options.dryRun ? " (dry run)" : ""}`);
  const pairs = mode === "pilot" ? state.pairs.filter((pair) => pair.pilot) : state.pairs.filter((pair) => !pair.pilot);
  for (const pair of pairs) {
    const done = pair.runs.F && pair.runs.C;
    console.log(`\n${pair.id}${pair.pilot ? " (pilot)" : ""}  order ${pair.order.join(" -> ")}${done ? "  (complete)" : ""}`);
    for (const arm of pair.order) {
      if (pair.runs[arm]) {
        console.log(`  arm ${arm}: done, ${pair.runs[arm]}`);
        continue;
      }
      const args = runArgs({ ...options, arm, pilot: Boolean(pair.pilot) });
      console.log(`  arm ${arm}: would run: node ${path.relative(process.cwd(), args[0]) || args[0]} ${args.slice(1).join(" ")}`);
    }
    if (!done) {
      console.log(`  after both runs: node bench/collect.mjs --root ${options.root} --run <id>`);
      console.log(`                   node bench/grade.mjs run <id> --root ${options.root}`);
      console.log(`                   node bench/grade.mjs judge ${pair.id} --root ${options.root}`);
    }
  }
  console.log("\n(dry run: nothing started, no limits probed)");
}

// ── main ──

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = resolveRoot(opts.root);
  const claudeBin = opts.claudeBin ?? process.env.BENCH_CLAUDE_BIN?.trim() ?? null;
  const options = { root, stretch: opts.stretch, capMin: opts.capMin, claudeBin, dryRun: opts.dryRun };

  const state = ensureState(root, { seed: opts.seed, mode: opts.mode, n: opts.n });

  if (opts.dryRun) {
    printPlan(state, options, opts.mode);
    return;
  }

  writeState(root, state);
  console.log(`bench: schedule ${opts.mode}, seed ${state.seed}, root ${root}`);

  const pairs = opts.mode === "pilot" ? state.pairs.filter((pair) => pair.pilot) : state.pairs.filter((pair) => !pair.pilot);
  const bin = claudeBin ?? "claude";

  // The window has to be under the headroom line, and nothing is probed twice
  // in a row for nothing: one reading, then a wait and one more reading.
  async function windowNow() {
    const probe = await claudeWindow({ root, claudeBin: bin });
    if (probe.error) console.log(`bench: limit probe: ${probe.error}`);
    return probe;
  }

  async function waitUnderHeadroom(why) {
    let probe = await windowNow();
    let pct = fiveHourPct(probe.windows);
    for (let attempt = 0; attempt < 3 && pct !== null && pct > HEADROOM_PCT; attempt += 1) {
      await waitForReset(probe.windows, `${why}: the five-hour window is at ${pct}%`);
      probe = await windowNow();
      pct = fiveHourPct(probe.windows);
    }
    if (pct !== null && pct > HEADROOM_PCT) {
      throw new Error(`bench: the five-hour window is still at ${pct}% (resets ${describeReset(probe.windows)}); stopping`);
    }
    return pct;
  }

  for (const pair of pairs) {
    if (pair.runs.F && pair.runs.C) {
      console.log(`bench: ${pair.id} is complete, skipped`);
      continue;
    }

    // The spread rule: the last pair's use must not push this window past 95%.
    const index = state.pairs.indexOf(pair);
    const previous = lastFinishedPair(state, index);
    const usedBefore = previous ? pairDeltaPct(root, previous) : null;
    let probe = await windowNow();
    let pct = fiveHourPct(probe.windows);
    for (let attempt = 0; attempt < 3 && pct !== null && typeof usedBefore === "number" && pct + usedBefore > SPREAD_PCT; attempt += 1) {
      await waitForReset(probe.windows, `at ${pct}% plus ${usedBefore.toFixed(1)} points for the last pair would pass ${SPREAD_PCT}%`);
      probe = await windowNow();
      pct = fiveHourPct(probe.windows);
    }
    if (pct !== null) console.log(`bench: ${pair.id}: five-hour window at ${pct}%${usedBefore !== null ? `, last pair used ${usedBefore.toFixed(1)}` : ""}`);

    for (const arm of pair.order) {
      if (pair.runs[arm]) {
        console.log(`bench: ${pair.id}: arm ${arm} already done (${pair.runs[arm]})`);
        continue;
      }
      const headroom = await waitUnderHeadroom(`before arm ${arm}`);
      if (headroom !== null) console.log(`bench: ${pair.id}: headroom ok at ${headroom}%`);
      const id = await runArm(options, { pair, arm });
      pair.runs[arm] = id;
      writeState(root, state);
      await afterRun(root, id);
      if (pair.runs.F && pair.runs.C) {
        const delta = pairDeltaPct(root, pair);
        console.log(`bench: ${pair.id} complete${delta !== null ? `, the pair used ${delta.toFixed(1)} points of the five-hour window` : ""}`);
        await judgePair(root, pair.id);
      }
    }
  }

  if (opts.mode === "pilot") console.log("bench: pilot done");
  else console.log("bench: pairs done");
}

main().catch((err) => {
  console.error(`bench: ${err.message}`);
  process.exitCode = 1;
});
