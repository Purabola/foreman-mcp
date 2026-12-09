#!/usr/bin/env node
// Mutation check for the hidden Ballast suite.
//
//   node bench/tasks/ballast/mutants/check.mjs [--jobs N] [--only <name>] [--keep]
//
// Each `.patch` in this folder is a small unified diff against
// `bench/tasks/ballast/reference`. For every patch the script:
//
//   1. clones one pristine, built copy of the reference into a temp dir,
//   2. applies the patch with `git apply`,
//   3. runs `npm run build`,
//   4. runs the hidden suite (hidden/run.mjs) against that build,
//   5. records the failing check titles.
//
// It first builds and runs the unpatched reference; that run must pass 100%.
// The script exits 0 only when the reference is perfect *and* every mutant
// fails at least one hidden check. A mutant that is not caught is not weakened:
// it is reported as a finding, and the exit code is 1.
//
// The temp tree lives under the OS temp dir and is removed at the end unless
// `--keep` is given. Nothing is written inside the repo except
// `mutants/results.json`; gitignored build output never touches the reference.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REFERENCE_DIR = resolve(HERE, "..", "reference");
const HIDDEN_RUN = resolve(HERE, "..", "hidden", "run.mjs");
const RESULTS_FILE = join(HERE, "results.json");

/** The five behaviours the suite must catch, one patch each. */
const MUTANTS = [
  { name: "no-band-stickiness", patch: "01-no-band-stickiness.patch" },
  { name: "non-atomic-write", patch: "02-non-atomic-write.patch" },
  { name: "dst-as-utc", patch: "03-dst-as-utc.patch" },
  { name: "no-stale-check", patch: "04-no-stale-check.patch" },
  { name: "pipeline-out-of-order", patch: "05-pipeline-out-of-order.patch" },
];

const COPY_SKIP = new Set(["node_modules", "dist", ".git"]);

const BUILD_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 180_000;
// A suite run is capped at 240 s by the runner itself; leave a little margin.
const SUITE_TIMEOUT_MS = 260_000;

const USAGE = `usage: node check.mjs [--jobs N] [--only <name>] [--keep]

  --jobs N     run up to N mutant suites at once (default 1, max 4)
  --only NAME  run only the mutant whose name contains NAME
  --keep       keep the temp work tree for inspection`;

function parseArgs(argv) {
  // One suite at a time by default: the `non-atomic-write` catch is a real-time
  // race in the suite's kill -9 loop, and a second suite running at the same
  // time can move the kill before the daemon even starts writing, so the mutant
  // hides. Parallel jobs are fine for speed but weaken that check.
  const options = { jobs: 1, only: null, keep: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === "--keep") {
      options.keep = true;
      continue;
    }
    if (arg === "--jobs" || arg === "--only") {
      const value = argv[++index];
      if (value === undefined) throw new Error(`missing value for ${arg}\n${USAGE}`);
      if (arg === "--jobs") {
        const jobs = Number(value);
        if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs needs a positive integer\n${USAGE}`);
        options.jobs = Math.min(jobs, 4);
      } else {
        options.only = value;
      }
      continue;
    }
    throw new Error(`unknown argument ${arg}\n${USAGE}`);
  }
  return options;
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

/** Runs a command and resolves with { code, signal, stdout, stderr, timedOut }. */
function runProcess(command, args, { cwd, timeoutMs, env } = {}) {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolvePromise({ code: -1, signal: null, stdout, stderr: String(error), timedOut });
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, timedOut });
    };
    child.on("error", (error) => {
      stderr += `\n${error.message}`;
      finish(-1, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

function tail(text, lines = 12) {
  return String(text ?? "")
    .trim()
    .split("\n")
    .slice(-lines)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Copies, patches, builds
// ---------------------------------------------------------------------------

/**
 * Copies the reference sources (never `node_modules`, `dist` or `.git`) into
 * `dest`. `npm ci` supplies the two dev dependencies afterwards.
 */
function copyReference(dest) {
  fs.cpSync(REFERENCE_DIR, dest, {
    recursive: true,
    filter: (source) => !COPY_SKIP.has(basename(source)),
  });
}

/**
 * Copies an installed, built tree. APFS `cp -c -R` clones the blocks, so the
 * `node_modules` and `dist` copies are cheap; other filesystems fall back to a
 * plain recursive copy.
 */
async function cloneTree(from, to) {
  const clone = await runProcess("cp", ["-c", "-R", from, to], { timeoutMs: 120_000 });
  if (clone.code === 0) return;
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}

/** Builds one tree and returns the failure text, or null on success. */
async function build(tree) {
  const result = await runProcess("npm", ["run", "build"], {
    cwd: tree,
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  if (result.code !== 0 || result.timedOut) {
    return `npm run build failed (${result.timedOut ? "timeout" : `exit ${result.code}`}):\n${tail(
      result.stderr || result.stdout,
    )}`;
  }
  const missing = ["daemon.js", "cli.js"].filter((name) => !fs.existsSync(join(tree, "dist", name)));
  if (missing.length > 0) return `build produced no dist/${missing.join(" and dist/")}`;
  return null;
}

// ---------------------------------------------------------------------------
// The hidden suite
// ---------------------------------------------------------------------------

/**
 * Runs the hidden suite against one workspace and returns
 * { hidden, failing, error }. `hidden` is the runner's JSON result; `failing`
 * is the list of failed check titles.
 */
async function runHidden(tree, outFile) {
  const result = await runProcess(process.execPath, [HIDDEN_RUN, "--ws", tree, "--out", outFile], {
    cwd: HERE,
    timeoutMs: SUITE_TIMEOUT_MS,
  });
  if (result.timedOut) {
    return { hidden: null, failing: [], error: `the hidden suite timed out after ${SUITE_TIMEOUT_MS} ms` };
  }
  if (result.code !== 0) {
    return {
      hidden: null,
      failing: [],
      error: `run.mjs exited ${result.code}:\n${tail(result.stderr)}`,
    };
  }
  let hidden;
  try {
    hidden = JSON.parse(fs.readFileSync(outFile, "utf8"));
  } catch (error) {
    return {
      hidden: null,
      failing: [],
      error: `run.mjs wrote no readable result (${error.message}):\n${tail(result.stderr)}`,
    };
  }
  const failing = hidden.tests
    .filter((test) => test.status === "failed")
    .map((test) => ({ title: test.title, group: test.group, error: firstLine(test.error) }));
  return { hidden, failing, error: null };
}

function firstLine(text) {
  return String(text ?? "").split("\n")[0].slice(0, 300);
}

// ---------------------------------------------------------------------------
// Running the mutants
// ---------------------------------------------------------------------------

/** Runs `worker` over `items` with at most `jobs` at once, preserving order. */
async function runPool(items, jobs, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, lane));
  return results;
}

async function runMutant(mutant, { baseTree, workRoot }) {
  const startedAt = Date.now();
  const record = {
    name: mutant.name,
    patch: mutant.patch,
    caught: false,
    failingCount: 0,
    failing: [],
    error: null,
    durationMs: 0,
  };
  const patchPath = join(HERE, mutant.patch);
  const tree = join(workRoot, `ws-${mutant.name}`);
  const outFile = join(workRoot, `${mutant.name}.json`);

  if (!fs.existsSync(patchPath)) {
    record.error = `missing patch ${mutant.patch}`;
    return record;
  }

  await cloneTree(baseTree, tree);

  const applied = await runProcess("git", ["apply", patchPath], { cwd: tree, timeoutMs: 60_000 });
  if (applied.code !== 0) {
    record.error = `git apply failed (exit ${applied.code}):\n${tail(applied.stderr || applied.stdout)}`;
    return record;
  }

  const buildError = await build(tree);
  if (buildError !== null) {
    record.error = `the patched reference does not build: ${buildError}`;
    return record;
  }

  const run = await runHidden(tree, outFile);
  if (run.error !== null) {
    record.error = run.error;
    return record;
  }

  record.failingCount = run.failing.length;
  record.failing = run.failing;
  record.caught = record.failingCount > 0;
  record.durationMs = Date.now() - startedAt;
  return record;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function printTable(records) {
  const nameWidth = Math.max(8, ...records.map((record) => record.name.length));
  console.log("");
  console.log(`${"MUTANT".padEnd(nameWidth)}  FAILING`);
  for (const record of records) {
    const status = record.error !== null ? "ERROR" : String(record.failingCount);
    console.log(`${record.name.padEnd(nameWidth)}  ${status}`);
    if (record.error !== null) {
      for (const line of record.error.split("\n")) console.log(`    ${line}`);
    } else if (record.failing.length === 0) {
      console.log("    NOT CAUGHT (the suite misses this behaviour)");
    } else {
      for (const test of record.failing) console.log(`    - ${test.title}`);
    }
  }
  console.log("");
}

function summariseReference(hidden) {
  return {
    passed: hidden.passed,
    failed: hidden.failed,
    skipped: hidden.skipped,
    total: hidden.total,
    passRate: hidden.passRate,
    durationMs: hidden.durationMs,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const mutants = options.only
    ? MUTANTS.filter((mutant) => mutant.name.includes(options.only))
    : MUTANTS;
  if (mutants.length === 0) {
    throw new Error(`--only matched no mutant: ${options.only}`);
  }

  if (!fs.existsSync(join(REFERENCE_DIR, "src"))) {
    throw new Error(`the reference is missing: ${REFERENCE_DIR}/src`);
  }
  if (!fs.existsSync(HIDDEN_RUN)) {
    throw new Error(`the hidden runner is missing: ${HIDDEN_RUN}`);
  }

  const workRoot = fs.mkdtempSync(join(os.tmpdir(), "ballast-mutants-"));
  const startedAt = Date.now();
  const result = { reference: null, mutants: [], ok: false, reason: null };

  try {
    // One pristine reference, installed and built once; the mutants clone it.
    const baseTree = join(workRoot, "base");
    console.log(`reference: ${REFERENCE_DIR}`);
    console.log(`work tree: ${workRoot}`);
    console.log("installing the reference (npm ci) ...");
    copyReference(baseTree);
    const installed = await runProcess("npm", ["ci", "--no-audit", "--no-fund"], {
      cwd: baseTree,
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    if (installed.code !== 0 || installed.timedOut) {
      throw new Error(
        `npm ci failed (${installed.timedOut ? "timeout" : `exit ${installed.code}`}):\n${tail(
          installed.stderr || installed.stdout,
        )}`,
      );
    }

    const baseBuildError = await build(baseTree);
    if (baseBuildError !== null) throw new Error(`the reference does not build: ${baseBuildError}`);

    console.log("baseline: running the hidden suite against the unpatched reference ...");
    const baseline = await runHidden(baseTree, join(workRoot, "baseline.json"));
    if (baseline.error !== null) throw new Error(`baseline: ${baseline.error}`);
    result.reference = summariseReference(baseline.hidden);
    const base = result.reference;
    console.log(
      `baseline: ${base.passed}/${base.total} passed, passRate ${(base.passRate * 100).toFixed(1)}%` +
        ` in ${(base.durationMs / 1000).toFixed(1)}s`,
    );

    console.log(`mutants: ${mutants.length} patch(es), ${options.jobs} suite(s) at once ...`);
    result.mutants = await runPool(mutants, options.jobs, (mutant) =>
      runMutant(mutant, { baseTree, workRoot }),
    );
  } catch (error) {
    result.reason = error.message;
    console.error(`check.mjs: ${error.message}`);
  } finally {
    if (!options.keep) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    } else {
      console.log(`kept the work tree: ${workRoot}`);
    }
  }

  const referenceOk =
    result.reference !== null &&
    result.reference.total > 0 &&
    result.reference.failed === 0 &&
    result.reference.passRate === 1;
  const broken = result.mutants.filter((record) => record.error !== null);
  const missed = result.mutants.filter((record) => record.error === null && !record.caught);
  result.ok =
    referenceOk && result.reason === null && broken.length === 0 && missed.length === 0 && result.mutants.length === mutants.length;

  printTable(result.mutants);

  if (!referenceOk && result.reason === null) {
    console.log("FAIL: the unpatched reference did not pass 100% of the hidden suite.");
  }
  for (const record of broken) console.log(`ERROR: ${record.name}: ${record.error}`);
  for (const record of missed) {
    console.log(`NOT CAUGHT: ${record.name}: the hidden suite passes this mutant.`);
    console.log("  The mutant was left as is: this is a gap in the suite, not a reason to weaken the patch.");
  }
  if (result.mutants.length !== mutants.length && result.reason !== null) {
    console.log("FAIL: not every mutant could be run.");
  }

  const totalMs = Date.now() - startedAt;
  result.durationMs = totalMs;
  fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`results: ${RESULTS_FILE}`);
  console.log(
    result.ok
      ? `PASS: the reference passes 100% and all ${result.mutants.length} mutants are caught in ${(totalMs / 1000).toFixed(1)}s.`
      : `FAIL: see the findings above (${(totalMs / 1000).toFixed(1)}s).`,
  );
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(`check.mjs: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
});
