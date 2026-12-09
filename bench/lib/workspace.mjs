// The starting workspace for one run: a fresh copy of the task's start repo
// (by default bench/task; Ballast's is bench/tasks/ballast/task), its
// dependencies cloned from the shared cache, and one git commit.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKIP = new Set(["node_modules", "dist", "test-results", "playwright-report"]);

export function benchRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

// The start repo of a task: its descriptor's taskDir, or the fixture a test
// points the harness at (BENCH_BALLAST_TASK_DIR for Ballast, as
// BENCH_TASK_DIR is for Shuttle).
export function taskDirForTask(task, env = process.env) {
  const name = task.name === "ballast" ? "BENCH_BALLAST_TASK_DIR" : "BENCH_TASK_DIR";
  const given = env[name]?.trim();
  return given ? path.resolve(given) : task.taskDir;
}

// Ballast has no stretch section; Shuttle keeps its env override.
export function stretchFileForTask(task, env = process.env) {
  if (!task.stretchFile) return null;
  const given = env.BENCH_STRETCH_FILE?.trim();
  return given ? path.resolve(given) : task.stretchFile;
}

function run(cmd, args, options) {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
  if (result.error) throw new Error(`${cmd} ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) {
    const tail = (result.stderr || result.stdout || "").trim().split("\n").slice(-10).join("\n");
    throw new Error(`${cmd} ${args.join(" ")} failed (${result.status})${tail ? `:\n${tail}` : ""}`);
  }
  return result.stdout;
}

// Dependencies are installed once in bench/task and cloned per run, so neither
// arm pays for npm install and every run starts with the same tree.
function ensureDeps(taskDir) {
  const modules = path.join(taskDir, "node_modules");
  if (fs.existsSync(modules)) return modules;
  console.log(`bench: installing the task dependencies once (npm ci in ${taskDir})`);
  run("npm", ["ci"], {
    cwd: taskDir,
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (!fs.existsSync(modules)) throw new Error(`npm ci did not create ${modules}`);
  return modules;
}

function cloneTree(from, to) {
  const clone = spawnSync("cp", ["-c", "-R", from, to], { encoding: "utf8" });
  // APFS clones need both paths on the same volume; a plain copy always works.
  if (clone.status !== 0) execFileSync("cp", ["-R", from, to], { stdio: "ignore" });
}

export function makeWorkspace({ ws, taskDir, stretch, stretchFile }) {
  if (!fs.existsSync(taskDir)) throw new Error(`the task repo is missing: ${taskDir} (set BENCH_TASK_DIR or BENCH_BALLAST_TASK_DIR)`);
  fs.mkdirSync(ws, { recursive: true });
  for (const entry of fs.readdirSync(taskDir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    fs.cpSync(path.join(taskDir, entry.name), path.join(ws, entry.name), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  if (stretch) {
    if (!fs.existsSync(stretchFile)) {
      throw new Error(`the stretch spec is missing: ${stretchFile} (set BENCH_STRETCH_FILE)`);
    }
    fs.copyFileSync(stretchFile, path.join(ws, "GAME-stretch.md"));
  }
  cloneTree(ensureDeps(taskDir), path.join(ws, "node_modules"));
  commitStart(ws);
}

// A launch check must not invite work: the smoke workspace holds one README
// and nothing else, so a model turn can only answer the prompt.
export function makeSmokeWorkspace(ws) {
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "README.md"), "# Launch check\n\nLaunch check. Nothing to build.\n");
  commitStart(ws);
}

function commitStart(ws) {
  run("git", ["init", "-q", "-b", "main"], { cwd: ws });
  run("git", ["config", "user.name", "bench"], { cwd: ws });
  run("git", ["config", "user.email", "bench@localhost"], { cwd: ws });
  run("git", ["add", "-A"], { cwd: ws });
  run("git", ["-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-q", "-m", "start"], { cwd: ws });
  const dirty = run("git", ["status", "--porcelain"], { cwd: ws }).trim();
  if (dirty) throw new Error(`the workspace is not git-clean after the first commit:\n${dirty}`);
}
