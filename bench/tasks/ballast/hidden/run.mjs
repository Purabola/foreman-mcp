#!/usr/bin/env node
// Hidden-suite runner for the Ballast benchmark.
//
//   node run.mjs --ws <workspace> --out <file.json> [--grep <regex>]
//
// Runs `node --test` over tests/*.test.mjs against the build in <workspace>/dist
// and writes hidden.json:
//
//   { total, passed, failed, skipped, passRate, durationMs,
//     tests: [{ id, title, group, status, durationMs, error }],
//     groups: { protocol, policy, schedule, persistence, faults, cli, lifecycle:
//               { passed, failed, total, passRate } },
//     faultScore }
//
// A failing test is data, not a runner failure: the runner exits 0 whenever it
// could produce a result, including when the build is missing (every test is
// then reported failed with "build output missing") or the run hits its cap.
//
// Environment overrides, for the runner's own self-tests only:
//   BALLAST_TESTS_DIR        the directory holding the *.test.mjs files
//   BALLAST_RUN_TIMEOUT_MS   the whole-run cap (default 240000)
import { spawn } from "node:child_process";
import fs, { realpathSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./lib/env.mjs";

const SUITE_DIR = dirname(fileURLToPath(import.meta.url));

export const GROUPS = ["protocol", "policy", "schedule", "persistence", "faults", "cli", "lifecycle"];

// The contract's numbers. BALLAST_RUN_TIMEOUT_MS overrides the cap for the
// runner's own self-tests only.
export const RUN_CAP_MS = 240_000;
export const TEST_TIMEOUT_MS = 20_000;
export const TEST_CONCURRENCY = 4;
const KILL_GRACE_MS = 2000;

const USAGE = "usage: node run.mjs --ws <workspace> --out <file.json> [--grep <regex>]";

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function runCapMs() {
  return positiveInt(process.env.BALLAST_RUN_TIMEOUT_MS, RUN_CAP_MS);
}

function parseArgs(argv) {
  const args = { ws: null, out: null, grep: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--ws" || arg === "--out" || arg === "--grep") {
      const value = argv[++index];
      if (value === undefined) throw new Error(`missing value for ${arg}\n${USAGE}`);
      if (arg === "--ws") args.ws = value;
      else if (arg === "--out") args.out = value;
      else args.grep = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  if (!args.ws) throw new Error(`--ws is required\n${USAGE}`);
  if (!args.out) throw new Error(`--out is required\n${USAGE}`);
  return args;
}

// ── test discovery ──
//
// node:test titles are only known once a test module runs. The runner needs an
// idea of them up front for two cases that never get that far: a missing build,
// and a run killed by the cap. A static scan of the test files covers the usual
// `test("group: title", ...)` form; tests built at runtime are not discovered,
// which is why this list is only merged in when the run did not finish.

const CALL_RE =
  /^[ \t]*(?:await[ \t]+)?(?:t\.)?(?:test|it)(?:\.(?:only|skip|todo|concurrent|failing))?\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`)/gm;

export function discoverTests(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const titles = [];
  CALL_RE.lastIndex = 0;
  let match;
  while ((match = CALL_RE.exec(text)) !== null) {
    const title = match[1] ?? match[2] ?? match[3];
    if (typeof title === "string" && title !== "") titles.push({ file, title });
  }
  return titles;
}

function slugify(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function splitTitle(title, file) {
  const fileBase = basename(file ?? "").replace(/\.test\.mjs$/, "").replace(/\.mjs$/, "");
  if (typeof title === "string") {
    const index = title.indexOf(": ");
    if (index > 0) return { group: title.slice(0, index).trim() || fileBase, title };
  }
  return { group: fileBase || "unknown", title: typeof title === "string" ? title : String(title) };
}

function groupRank(group) {
  const index = GROUPS.indexOf(group);
  return index < 0 ? GROUPS.length : index;
}

function makeEntry(entry, usedIds) {
  const rawTitle = entry.rawTitle ?? entry.title;
  const file = entry.file;
  const { group, title } = splitTitle(rawTitle, file);
  const colon = title.indexOf(": ");
  const slug = slugify(colon >= 0 ? title.slice(colon + 2) : title) || "test";
  let id = `${group}-${slug}`;
  let suffix = 2;
  while (usedIds.has(id)) id = `${group}-${slug}-${suffix++}`;
  usedIds.add(id);
  return {
    id,
    title,
    group,
    status: entry.status,
    durationMs: Math.round(Number.isFinite(entry.durationMs) ? entry.durationMs : 0),
    error: entry.status === "failed" ? entry.error ?? "test failed without a message" : null,
  };
}

// ── running ──

function readReport(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A half-written last line after a kill is expected.
    }
  }
  return events;
}

function runNodeTest({ ws, files, grep }) {
  const reportFile = join(tmpDir(), "report.jsonl");
  const argv = [
    "--test",
    `--test-concurrency=${TEST_CONCURRENCY}`,
    `--test-timeout=${TEST_TIMEOUT_MS}`,
    `--test-reporter=${join(SUITE_DIR, "lib", "reporter.mjs")}`,
  ];
  if (grep) argv.push(`--test-name-pattern=${grep.source}`);
  argv.push(...files);

  return new Promise((done) => {
    const startedAt = Date.now();
    // A runner started from inside another node:test session must not inherit
    // that session's marker: the child would run as a test-file subprocess and
    // never load the reporter.
    const env = {
      ...process.env,
      BALLAST_WS: ws,
      BALLAST_REPORT_FILE: reportFile,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
    delete env.NODE_TEST_CONTEXT;

    // Its own process group: when the cap fires, the SIGTERM reaches the test
    // file processes too, not only the coordinator between them.
    const proc = spawn(process.execPath, argv, {
      cwd: SUITE_DIR,
      detached: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => (stdout = (stdout + chunk).slice(-65536)));
    proc.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-65536)));

    let timedOut = false;
    let settled = false;
    const signalGroup = (signal) => {
      try {
        process.kill(-proc.pid, signal);
      } catch {
        try {
          proc.kill(signal);
        } catch {
          // Already gone.
        }
      }
    };
    const cap = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      const hard = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
      hard.unref?.();
    }, runCapMs());
    cap.unref?.();

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(cap);
      done({
        events: readReport(reportFile),
        timedOut,
        code,
        signal,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        reportFile,
      });
    };

    proc.on("error", (error) => {
      stderr += `\n${error.message}`;
      finish(null, null);
    });
    proc.on("close", (code, signal) => finish(code, signal));
  });
}

// ── results ──

function isFileEvent(event) {
  return event.fileEvent === true;
}

/**
 * Turn the reporter events into the hidden.json test list.
 * `run` is the object runNodeTest resolves with; `discovered` is the static
 * scan, used only when the run did not finish.
 */
export function buildTests({ events, discovered = [], finished = true, reason = "" }) {
  const leaves = [];
  const seen = new Set();
  const started = [];
  const startedSet = new Set();
  const fileFailures = new Map();
  const suiteFailures = [];
  const filesWithLeaves = new Set();

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const file = typeof event.file === "string" ? event.file : "";
    if (isFileEvent(event)) {
      if (event.type === "test:fail") fileFailures.set(file, event.error ?? "the test file failed");
      continue;
    }
    const name = typeof event.name === "string" ? event.name : null;
    if (name === null || file === "") continue;

    // A describe() container reports itself as a test. It is not a check of
    // its own; only its children are. A container that fails while no leaf
    // test failed is kept, so an after-hook error cannot vanish.
    if (event.suite === true) {
      if (event.type === "test:fail") suiteFailures.push({ file, name, error: event.error ?? null });
      continue;
    }

    if (event.type === "test:start") {
      const key = `${file}\u0000${name}`;
      if (!startedSet.has(key)) {
        startedSet.add(key);
        started.push({ file, name });
      }
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;

    const key = `${file}\u0000${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    filesWithLeaves.add(file);
    leaves.push({
      file,
      title: name,
      status: event.type === "test:fail" ? "failed" : event.skip || event.todo ? "skipped" : "passed",
      durationMs: event.durationMs ?? 0,
      error: event.error ?? null,
      order: leaves.length,
    });
  }

  // A suite that failed on its own (an after hook, a broken setup) has no
  // failed child to speak for it.
  for (const suite of suiteFailures) {
    if (leaves.some((leaf) => leaf.file === suite.file && leaf.status === "failed")) continue;
    leaves.push({
      file: suite.file,
      title: suite.name,
      status: "failed",
      durationMs: 0,
      error: suite.error,
      order: leaves.length,
    });
  }

  // A test file that threw while loading reports itself as a failed test and
  // never reports any leaf tests. Give it one visible failing entry.
  for (const [file, error] of fileFailures) {
    if (filesWithLeaves.has(file)) continue;
    const base = basename(file).replace(/\.test\.mjs$/, "");
    leaves.push({
      file,
      title: `${base}: the test file failed to load`,
      status: "failed",
      durationMs: 0,
      error,
      order: leaves.length,
    });
  }

  // A run that was cut short leaves gaps. Fill them from the static scan and
  // from the tests that had started, so a hung build cannot look half-passing.
  // Matching is by title: node can report a different absolute path form
  // (/tmp vs /private/tmp on macOS) than the scan used.
  if (!finished) {
    const suffix = reason ? ` (${reason})` : "";
    const seenTitles = new Set(leaves.map((leaf) => leaf.title));
    for (const { file, title } of discovered) {
      if (seenTitles.has(title)) continue;
      seenTitles.add(title);
      leaves.push({
        file,
        title,
        status: "failed",
        durationMs: 0,
        error: `the test did not finish: the suite run was stopped before it reported a result${suffix}`,
        order: leaves.length,
      });
    }
    for (const { file, name } of started) {
      if (seenTitles.has(name)) continue;
      seenTitles.add(name);
      leaves.push({
        file,
        title: name,
        status: "failed",
        durationMs: 0,
        error: `the test did not finish: the suite run was stopped while it was running${suffix}`,
        order: leaves.length,
      });
    }
  }

  leaves.sort((a, b) => groupRank(splitTitle(a.title, a.file).group) - groupRank(splitTitle(b.title, b.file).group) || a.order - b.order);

  const usedIds = new Set();
  return leaves.map((leaf) => makeEntry(leaf, usedIds));
}

export function summarise(tests, durationMs) {
  const passed = tests.filter((test) => test.status === "passed").length;
  const failed = tests.filter((test) => test.status === "failed").length;
  const skipped = tests.filter((test) => test.status === "skipped").length;
  const counted = tests.length - skipped;

  const groups = {};
  for (const group of GROUPS) groups[group] = { passed: 0, failed: 0, total: 0, passRate: 0, skipped: 0 };
  for (const test of tests) {
    const group = groups[test.group] ?? (groups[test.group] = { passed: 0, failed: 0, total: 0, passRate: 0, skipped: 0 });
    group.total += 1;
    if (test.status === "passed") group.passed += 1;
    else if (test.status === "failed") group.failed += 1;
    else group.skipped += 1;
  }
  for (const group of Object.values(groups)) {
    const groupCounted = group.total - group.skipped;
    group.passRate = groupCounted > 0 ? group.passed / groupCounted : 0;
    delete group.skipped;
  }

  return {
    total: tests.length,
    passed,
    failed,
    skipped,
    passRate: counted > 0 ? passed / counted : 0,
    durationMs: Math.round(durationMs),
    tests,
    groups,
    faultScore: groups.faults ? groups.faults.passRate : 0,
  };
}

function writeResult(outFile, hidden) {
  fs.mkdirSync(dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(hidden, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ws = resolve(args.ws);
  const outFile = resolve(args.out);

  let grep = null;
  if (args.grep !== null) {
    try {
      grep = new RegExp(args.grep);
    } catch (error) {
      throw new Error(`--grep is not a valid regular expression: ${error.message}`);
    }
  }

  const testsDir = process.env.BALLAST_TESTS_DIR ? resolve(process.env.BALLAST_TESTS_DIR) : join(SUITE_DIR, "tests");
  let files = [];
  try {
    files = fs
      .readdirSync(testsDir)
      .filter((name) => name.endsWith(".test.mjs"))
      .sort()
      .map((name) => join(testsDir, name));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const discovered = files
    .flatMap((file) => discoverTests(file))
    .filter((test) => grep === null || grep.test(test.title));

  const missing = ["daemon.js", "cli.js"].filter((name) => !fs.existsSync(join(ws, "dist", name)));
  if (missing.length > 0) {
    const usedIds = new Set();
    const tests = discovered.map((test) =>
      makeEntry(
        { rawTitle: test.title, file: test.file, status: "failed", durationMs: 0, error: "build output missing" },
        usedIds,
      ),
    );
    const hidden = summarise(tests, 0);
    writeResult(outFile, hidden);
    process.stderr.write(
      `run.mjs: ${join(ws, "dist")} has no ${missing.join(" and ")}: ` +
        `${tests.length} tests reported failed -> ${outFile}\n`,
    );
    return;
  }

  if (files.length === 0) {
    writeResult(outFile, summarise([], 0));
    process.stderr.write(`run.mjs: no *.test.mjs in ${testsDir} -> ${outFile}\n`);
    return;
  }

  const run = await runNodeTest({ ws, files, grep });
  const hasReport = run.events.length > 0;
  const finished = hasReport && !run.timedOut && run.signal === null && (run.code === 0 || run.code === 1);
  const reason = !hasReport
    ? "the test runner produced no report"
    : run.timedOut
      ? `the run hit its ${runCapMs()} ms cap`
      : run.signal
        ? `the test process was killed by ${run.signal}`
        : `the test process exited with code ${run.code}`;

  const tests = buildTests({
    events: run.events,
    discovered,
    finished,
    reason,
  });
  const hidden = summarise(tests, run.durationMs);
  writeResult(outFile, hidden);

  if (hidden.failed > 0) {
    for (const test of hidden.tests.filter((entry) => entry.status === "failed").slice(0, 5)) {
      const firstLine = String(test.error ?? "").split("\n")[0].slice(0, 300);
      process.stderr.write(`run.mjs: FAIL ${test.title}: ${firstLine}\n`);
    }
    if (run.stderr.trim()) {
      const tail = run.stderr.trim().split("\n").slice(-20).join("\n");
      process.stderr.write(`${tail}\n`);
    }
  }

  const rate = (hidden.passRate * 100).toFixed(1);
  process.stderr.write(
    `run.mjs: ${hidden.passed} passed, ${hidden.failed} failed, ${hidden.skipped} skipped ` +
      `(${rate}% of ${hidden.total - hidden.skipped}), fault score ${(hidden.faultScore * 100).toFixed(1)}% ` +
      `in ${(hidden.durationMs / 1000).toFixed(1)}s -> ${outFile}\n`,
  );
  process.exitCode = 0;
}

// realpath, because the installed copy may sit behind a symlink (/tmp on
// macOS, for one) and import.meta.url is always the resolved path.
function invokedDirectly() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    process.stderr.write(`run.mjs: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  });
}
