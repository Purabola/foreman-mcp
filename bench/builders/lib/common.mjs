// Shared helpers for the builder bench: paths, models, args, tasks, JSON,
// child processes and run discovery. Nothing here imports src/core.js, so a
// dry run and the tests can use it without touching a foreman home.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const BUILDERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_DIR = path.resolve(BUILDERS_DIR, "..", "..");
export const CORE_PATH = path.join(REPO_DIR, "src", "core.js");
export const OPS_PATH = path.join(REPO_DIR, "src", "ops.js");
export const REVIEW_PATH = path.join(REPO_DIR, "src", "review.js");

// Model key -> the OpenCode model id foreman pins with FOREMAN_MODEL.
export const MODELS = {
  deepseek: "deepseek/deepseek-flash",
  ember: "meta/muse-ember-1.1",
  // Effort variants of Ember, for effort tests. foreman keeps a pinned
  // variant (it adds #high only to a model without one).
  "ember-xhigh": "meta/muse-ember-1.1#xhigh",
  "ember-max": "meta/muse-ember-1.1#max",
};
export const MODEL_KEYS = Object.keys(MODELS);
// What a plain matrix runs and what the judge pairs by default.
export const DEFAULT_MODELS = ["deepseek", "ember"];

// What the harness tells a builder that asks the architect a question.
export const NO_ARCHITECT = "No architect is available in this run: use your default and say so in risks.";

// The tasks folder. BENCH_BUILDERS_TASKS points the harness at another one
// (the tests use a fixture task).
export const tasksDir = () => path.resolve(process.env.BENCH_BUILDERS_TASKS || path.join(BUILDERS_DIR, "tasks"));

export function expandHome(dir) {
  if (dir === "~") return os.homedir();
  if (dir.startsWith("~/")) return path.join(os.homedir(), dir.slice(2));
  return dir;
}

// --root, else BENCH_BUILDERS_ROOT, else ~/foreman-bench/builders.
export function benchRoot(given) {
  return path.resolve(expandHome(given || process.env.BENCH_BUILDERS_ROOT || path.join(os.homedir(), "foreman-bench", "builders")));
}

// A small flag parser: `spec` maps flag names to "bool" | "string" | "number" | "list".
export function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const name = arg.slice(2);
    const kind = spec[name];
    if (!kind) throw new Error(`unknown flag ${arg}`);
    if (kind === "bool") { out[name] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    i += 1;
    if (kind === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`${arg} needs a number, not ${value}`);
      out[name] = n;
    } else if (kind === "list") out[name] = value.split(",").map((s) => s.trim()).filter(Boolean);
    else out[name] = value;
  }
  return out;
}

export const readJson = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
};
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

// The names of every task folder that has a task.json.
export function listTasks(dir = tasksDir()) {
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  return names.filter((n) => fs.existsSync(path.join(dir, n, "task.json"))).sort();
}

// task.json + spec.md of one task, with its folder paths. Throws a plain
// message when something the harness needs is missing.
export function loadTask(name, dir = tasksDir()) {
  if (!name || /[/\\]/.test(name)) throw new Error(`bad task name ${JSON.stringify(name)}`);
  const root = path.join(dir, name);
  const json = readJson(path.join(root, "task.json"));
  if (!json) throw new Error(`no task ${name}: ${path.join(root, "task.json")} is missing or not JSON (tasks: ${listTasks(dir).join(", ") || "none"})`);
  const specFile = path.join(root, "spec.md");
  if (!fs.existsSync(specFile)) throw new Error(`task ${name} has no spec.md`);
  const start = path.join(root, "start");
  if (!fs.existsSync(start)) throw new Error(`task ${name} has no start/ folder`);
  return {
    ...json,
    name: json.name || name,
    title: json.title || name,
    kind: json.kind || "other",
    skills: json.skills || [],
    files: json.files || [],
    test_cmd: json.test_cmd || null,
    install: json.install ?? null,
    judge: json.judge ?? null,
    expectedMinutes: Number(json.expectedMinutes) || 8,
    spec: fs.readFileSync(specFile, "utf8"),
    dir: root,
    startDir: start,
    hiddenRun: path.join(root, "hidden", "run.mjs"),
  };
}

// The run cap: max(20, 3 x expectedMinutes) minutes.
export const capMinutes = (task) => Math.max(20, 3 * (Number(task.expectedMinutes) || 0));

// YYYYMMDD-HHMMSS in local time.
export function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}
export const runIdFor = (task, model, rep, date = new Date()) => `${stamp(date)}-${task}-${model}-r${rep}`;
export const comboKey = (task, model, rep) => `${task}|${model}|${rep}`;

// Every finished run under <root>/runs (a folder with result.json), newest
// last. The latest run per task|model|rep wins in `latestResults`.
export function allResults(root) {
  const runs = path.join(root, "runs");
  let names = [];
  try { names = fs.readdirSync(runs).sort(); } catch { return []; }
  const out = [];
  for (const name of names) {
    const r = readJson(path.join(runs, name, "result.json"));
    if (r && r.task && r.model && r.rep != null) out.push({ ...r, runDir: path.join(runs, name) });
  }
  return out;
}
export function latestResults(root) {
  const map = new Map();
  for (const r of allResults(root)) map.set(comboKey(r.task, r.model, r.rep), r);
  return map;
}

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 << 20 }).trimEnd();
}

// Run a command with a hard time limit. It runs in its own process group, and
// a timeout kills the whole group, so a hung test or browser cannot outlive
// it. Output is written to `logFile` when given and its tail returned.
export function runProc(cmd, args, { cwd, env = process.env, timeoutMs, logFile, shell = false, tailBytes = 4000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, shell, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, signal: null, timedOut: false, durationMs: 0, tail: String(e.message), error: String(e.message) });
      return;
    }
    const log = logFile ? fs.createWriteStream(logFile) : null;
    const take = (chunk) => {
      log?.write(chunk);
      out += chunk;
      if (out.length > tailBytes * 4) out = out.slice(-tailBytes * 2);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
    }, timeoutMs) : null;
    let error = null;
    child.on("error", (e) => { error = String(e.message); });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      // Leftovers in the group (a server the command started) go too.
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      const finish = () => resolve({ code, signal, timedOut, durationMs: Date.now() - started, tail: out.slice(-tailBytes), error });
      if (log) log.end(finish); else finish();
    });
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
export const isMain = (url) => Boolean(process.argv[1]) && fileURLToPath(url) === fs.realpathSync(process.argv[1]);
