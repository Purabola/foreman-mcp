// Runs the hidden Playwright suite against a graded build and copies its
// summary into grade.json.
import path from "node:path";
import { exists, firstLine, formatMs, readJsonIf, runCommand } from "./util.mjs";

const HIDDEN_TIMEOUT_MS = 15 * 60_000;

export async function runHiddenSuite({ hiddenDir, distDir, gradeDir, stretch, log = () => {} }) {
  const runner = path.join(hiddenDir, "run.mjs");
  const outFile = path.join(gradeDir, "hidden.json");
  const errors = [];
  const started = Date.now();

  if (!(await exists(runner))) {
    errors.push(`hidden runner not found at ${runner}`);
    log(`hidden failed: ${errors[0]}`);
    return { summary: null, errors };
  }

  const args = [runner, "--dist", distDir, "--out", outFile];
  if (stretch) args.push("--stretch");
  const result = await runCommand(process.execPath, args, { cwd: hiddenDir, timeoutMs: HIDDEN_TIMEOUT_MS });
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

  const summary = summarizeHidden(data);
  log(`hidden ${summary.passed}/${summary.total} passed${summary.skipped ? ` (${summary.skipped} skipped)` : ""} in ${formatMs(durationMs)}`);
  return { summary, errors };
}

export function summarizeHidden(data) {
  const tests = Array.isArray(data.tests) ? data.tests : [];
  const count = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  const total = count(data.total, tests.length);
  const passed = count(data.passed, tests.filter((t) => t.status === "passed").length);
  const skipped = count(data.skipped, tests.filter((t) => t.status === "skipped").length);
  const failed = count(data.failed, tests.filter((t) => t.status === "failed").length);
  const graded = total - skipped;
  const passRate = Number.isFinite(data.passRate) ? data.passRate : graded > 0 ? passed / graded : 0;
  return {
    passed,
    failed,
    skipped,
    total,
    passRate: Math.round(passRate * 10_000) / 10_000,
  };
}
