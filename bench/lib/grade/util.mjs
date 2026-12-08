// Shared helpers for the grading CLIs: JSON files, paths, child processes.
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// --root on every CLI, else BENCH_ROOT, else ~/foreman-bench.
export function benchRoot(explicit) {
  return path.resolve(expandHome(explicit || process.env.BENCH_ROOT || path.join(os.homedir(), "foreman-bench")));
}

// The hidden suite lives outside the bench root on purpose: runs must not see it.
export function hiddenDirPath() {
  return path.resolve(expandHome(process.env.BENCH_HIDDEN_DIR || path.join(os.homedir(), ".foreman-bench", "hidden")));
}

export function expandHome(dir) {
  if (dir === "~") return os.homedir();
  if (dir.startsWith(`~${path.sep}`) || dir.startsWith("~/")) return path.join(os.homedir(), dir.slice(2));
  return dir;
}

export function readJson(file) {
  const text = readText(file);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`bad JSON in ${file}: ${error.message}`);
  }
}

export function readJsonIf(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`bad JSON in ${file}: ${error.message}`);
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
}

export async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

export async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

// Runs a command to completion. stdout/stderr are collected (capped) so build
// logs and judge replies can be saved instead of leaking to the terminal.
export function runCommand(bin, args, { cwd, env = process.env, input, timeoutMs, shell = false, maxBytes = 20 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, shell, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer = null;
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
    }
    child.stdout.on("data", (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk;
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(new Error(`cannot run ${bin}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {
      /* the child may exit before reading its stdin; the exit code tells the story */
    });
    child.stdin.end(input ?? "");
  });
}

export function formatMs(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function firstLine(text, maxLength = 400) {
  const line = String(text ?? "")
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return "";
  return line.length > maxLength ? `${line.slice(0, maxLength)}...` : line;
}
