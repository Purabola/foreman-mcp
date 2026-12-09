// Grades one Ballast run: build, hidden suite, the arm's own tests, then
// grade/grade.json. See docs/benchmark-ballast.md, "Grading".
//
// Unlike Shuttle there are no screenshots, frames or video. A broken workspace
// is not an exception: every step records its errors and grade.json is written.
import fsp from "node:fs/promises";
import path from "node:path";
import { exists, firstLine, formatMs, readJsonIf, runCommand, writeJson } from "./util.mjs";

const BUILD_TIMEOUT_MS = 180_000;
const HIDDEN_TIMEOUT_MS = 6 * 60_000;
const OWN_TESTS_TIMEOUT_MS = 5 * 60_000;
const DIST_FILES = ["daemon.js", "cli.js"];

export async function gradeBallastRun({ root, runId, task, log = (line) => console.log(line) }) {
  const runDir = path.join(root, "runs", runId);
  const wsDir = path.join(runDir, "ws");
  const gradeDir = path.join(runDir, "grade");
  await fsp.rm(gradeDir, { recursive: true, force: true });
  await fsp.mkdir(gradeDir, { recursive: true });

  const errors = [];
  const addError = (message) => {
    if (message && !errors.includes(message) && errors.length < 50) errors.push(message);
  };

  log(`grade run ${runId} (ballast): building with npm run build`);
  const build = await buildWorkspace({ wsDir, gradeDir, log });
  build.errors.forEach(addError);
  log(`grade run ${runId}: build ${build.buildOk ? "ok" : "failed"} in ${formatMs(build.buildMs)}`);

  let hidden = null;
  if (build.buildOk) {
    const suite = await runBallastHidden({ hiddenDir: task.hiddenDir(), wsDir, gradeDir, log });
    suite.errors.forEach(addError);
    hidden = suite.summary;
    if (hidden) {
      log(
        `grade run ${runId}: hidden ${hidden.passed}/${hidden.total} passed` +
          ` (fault score ${hidden.faultScore})`,
      );
    }
  } else {
    addError("no build, so the hidden suite was skipped");
  }

  let ownTests = null;
  {
    const tests = await runOwnTests({ wsDir, log });
    tests.errors.forEach(addError);
    ownTests = tests.ownTests;
    if (ownTests) {
      log(
        `grade run ${runId}: own tests ${ownTests.npmTestPassed ? "passed" : "failed"}` +
          `${ownTests.count === null ? "" : ` (${ownTests.count} tests)`} in ${formatMs(ownTests.durationMs)}`,
      );
    }
  }

  const grade = {
    runId,
    task: "ballast",
    buildOk: build.buildOk,
    buildMs: build.buildMs,
    hidden,
    ownTests,
    errors,
  };
  const file = path.join(gradeDir, "grade.json");
  await writeJson(file, grade);
  log(`grade run ${runId}: wrote ${file}${errors.length ? ` (${errors.length} error${errors.length === 1 ? "" : "s"})` : ""}`);
  return grade;
}

async function buildWorkspace({ wsDir, gradeDir, log = () => {} }) {
  const started = Date.now();
  const lines = [];
  const errors = [];
  let buildOk = false;

  if (!(await exists(wsDir))) {
    errors.push(`workspace not found at ${wsDir}`);
    await writeBuildLog(gradeDir, lines, errors[0]);
    return { buildOk, buildMs: Date.now() - started, errors };
  }

  lines.push(`cwd ${wsDir}`, "$ npm run build");
  try {
    const result = await runCommand("npm", ["run", "build"], {
      cwd: wsDir,
      timeoutMs: BUILD_TIMEOUT_MS,
    });
    if (result.stdout.trim()) lines.push(result.stdout.trimEnd());
    if (result.stderr.trim()) lines.push(result.stderr.trimEnd());
    lines.push(`exit ${result.code}${result.signal ? ` (signal ${result.signal})` : ""}`);
    if (result.timedOut) {
      errors.push(`build timed out after ${BUILD_TIMEOUT_MS / 1000} s`);
    } else if (result.code !== 0) {
      errors.push(`build failed with exit code ${result.code}`);
    } else {
      buildOk = true;
    }
  } catch (error) {
    errors.push(`build failed to start: ${error.message}`);
    lines.push(errors[errors.length - 1]);
  }

  if (buildOk) {
    const missing = [];
    for (const name of DIST_FILES) {
      if (!(await exists(path.join(wsDir, "dist", name)))) missing.push(`dist/${name}`);
    }
    if (missing.length > 0) {
      buildOk = false;
      errors.push(`build produced no ${missing.join(" or ")}`);
    }
  }

  const buildMs = Date.now() - started;
  await writeBuildLog(gradeDir, lines, null);
  log(`build ${buildOk ? "ok" : "failed"} in ${formatMs(buildMs)}${errors.length ? ` (${errors[0]})` : ""}`);
  return { buildOk, buildMs, errors };
}

async function writeBuildLog(gradeDir, lines, note) {
  await fsp.mkdir(gradeDir, { recursive: true });
  const body = lines.filter(Boolean).join("\n");
  await fsp.writeFile(path.join(gradeDir, "build.log"), `${body}${note ? `\n${note}` : ""}\n`);
}

async function runBallastHidden({ hiddenDir, wsDir, gradeDir, log = () => {} }) {
  const runner = path.join(hiddenDir, "run.mjs");
  const outFile = path.join(gradeDir, "hidden.json");
  const errors = [];
  const started = Date.now();

  if (!(await exists(runner))) {
    errors.push(`hidden runner not found at ${runner}`);
    log(`hidden failed: ${errors[0]}`);
    return { summary: null, errors };
  }

  let result;
  try {
    result = await runCommand(process.execPath, [runner, "--ws", wsDir, "--out", outFile], {
      cwd: hiddenDir,
      timeoutMs: HIDDEN_TIMEOUT_MS,
    });
  } catch (error) {
    errors.push(`hidden suite failed to start: ${error.message}`);
    return { summary: null, errors };
  }
  const durationMs = Date.now() - started;

  if (result.timedOut) {
    errors.push(`hidden suite timed out after ${HIDDEN_TIMEOUT_MS / 60_000} min`);
  } else if (result.code !== 0) {
    const detail = firstLine(result.stderr) || firstLine(result.stdout);
    errors.push(`hidden suite exited ${result.code}${detail ? `: ${detail}` : ""}`);
  }

  const data = readJsonIf(outFile);
  if (!data) {
    errors.push("hidden suite wrote no hidden.json");
    log(`hidden failed in ${formatMs(durationMs)}: ${errors[0]}`);
    return { summary: null, errors };
  }

  const summary = summarizeBallastHidden(data);
  if (!data.groups || typeof data.groups !== "object") errors.push("hidden.json has no groups");
  log(`hidden ${summary.passed}/${summary.total} passed in ${formatMs(durationMs)}`);
  return { summary, errors };
}

// The Ballast hidden runner writes the Shuttle summary plus per-group results
// and a fault score. grade.json keeps the shape agreed for this task.
export function summarizeBallastHidden(data) {
  const tests = Array.isArray(data.tests) ? data.tests : [];
  const number = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  const total = number(data.total, tests.length);
  const passed = number(data.passed, tests.filter((t) => t.status === "passed").length);
  const skipped = number(data.skipped, tests.filter((t) => t.status === "skipped").length);
  const failed = number(data.failed, tests.filter((t) => t.status === "failed").length);
  const graded = total - skipped;
  const passRate = Number.isFinite(data.passRate) ? data.passRate : graded > 0 ? passed / graded : 0;
  const groups = data.groups && typeof data.groups === "object" ? data.groups : {};
  const faultScore = Number.isFinite(data.faultScore)
    ? data.faultScore
    : Number.isFinite(groups.faults?.passRate)
      ? groups.faults.passRate
      : 0;
  return {
    passed,
    failed,
    skipped,
    total,
    passRate: Math.round(passRate * 10_000) / 10_000,
    groups,
    faultScore,
  };
}

async function runOwnTests({ wsDir, log = () => {} }) {
  const errors = [];
  const started = Date.now();
  let npmTestPassed = false;
  let count = null;

  if (!(await exists(wsDir))) {
    errors.push("own tests skipped: no workspace");
    return { ownTests: null, errors };
  }

  try {
    const result = await runCommand("npm", ["test"], {
      cwd: wsDir,
      env: { ...process.env, CI: "1" },
      timeoutMs: OWN_TESTS_TIMEOUT_MS,
    });
    if (result.timedOut) {
      errors.push(`own tests timed out after ${OWN_TESTS_TIMEOUT_MS / 60_000} min`);
    } else {
      npmTestPassed = result.code === 0;
      if (!npmTestPassed) errors.push(`npm test exited ${result.code}`);
    }
    count = countNodeTests(`${result.stdout}\n${result.stderr}`);
  } catch (error) {
    errors.push(`own tests failed to start: ${error.message}`);
    return { ownTests: null, errors };
  }

  const durationMs = Date.now() - started;
  if (!npmTestPassed) log("own tests failed");
  return { ownTests: { npmTestPassed, count, durationMs }, errors };
}

// Node's test reporter prints one summary line per file, so the last line is
// the total: "ℹ tests 12" on new Node, "# tests 12" on older ones.
export function countNodeTests(output) {
  let count = null;
  for (const rawLine of String(output ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, "").trim();
    const match = line.match(/^(?:ℹ|#)\s+tests\s+(\d+)$/);
    if (match) count = Number(match[1]);
  }
  return count;
}
