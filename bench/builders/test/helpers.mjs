// Shared helpers for the builder-bench tests. No model calls: OpenCode is
// fixtures/fake-opencode.mjs and the judge is a stub.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BUILDERS = path.resolve(TEST_DIR, "..");
export const FIXTURE_TASKS = path.join(TEST_DIR, "fixtures", "tasks");
export const FAKE_OPENCODE = path.join(TEST_DIR, "fixtures", "fake-opencode.mjs");

const made = [];
process.on("exit", () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
export function tmpDir(prefix = "bb-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

// The env every harness child gets: a private foreman home, the fake
// OpenCode, the fixture tasks and a fast poll.
// FOREMAN_CLAUDE points at a binary that does not exist, so a judge that
// misses its stub fails instead of calling the real `claude`.
export const NO_CLAUDE = "/nonexistent/claude-is-blocked-in-bench-tests";
export function harnessEnv(home, extra = {}) {
  const env = { ...process.env };
  for (const k of ["NODE_TEST_CONTEXT", "FOREMAN_MODEL", "FOREMAN_MAX_PARALLEL", "FOREMAN_PARALLEL_SCOPE", "BENCH_JUDGE_CMD", "BENCH_BUILDERS_ROOT"]) delete env[k];
  Object.assign(env, {
    FOREMAN_HOME: home, FOREMAN_OPENCODE: FAKE_OPENCODE, FOREMAN_CLAUDE: NO_CLAUDE,
    BENCH_BUILDERS_TASKS: FIXTURE_TASKS, BENCH_BUILDERS_POLL_MS: "200",
  }, extra);
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k];
  return env;
}

export function runNode(script, args, { env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(BUILDERS, script), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

export const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
export const onlyRunDir = (root) => {
  const names = fs.readdirSync(path.join(root, "runs"));
  if (names.length !== 1) throw new Error(`expected one run folder, found ${names.join(", ")}`);
  return path.join(root, "runs", names[0]);
};

// A fake finished run folder with result.json (and optional files).
export function fakeRun(root, result, files = {}) {
  const dir = path.join(root, "runs", result.runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

// The same guard for code that runs inside the test process itself.
process.env.FOREMAN_CLAUDE = NO_CLAUDE;
