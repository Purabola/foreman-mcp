// The CLI under test, run as a child process (SPEC.md §4.2, §13).
import { spawn } from "node:child_process";
import { cliJs } from "./env.mjs";

export const DEFAULT_TIMEOUT_MS = 5000;

function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * Run `node <ws>/dist/cli.js ...args [--socket <socket>]`.
 * Resolves with { code, stdout, stderr }.
 *
 * A CLI that does not exit within timeoutMs is killed; the result then has
 * code -1 and killed: true, so a check fails with a readable message instead
 * of a hung suite.
 */
export function runCli(args, options = {}) {
  if (!Array.isArray(args)) {
    return Promise.reject(new Error(`runCli(args) needs an array of arguments, got ${JSON.stringify(args)}`));
  }
  const { socket, timeoutMs = DEFAULT_TIMEOUT_MS, cwd } = options;
  const argv = [...args.map(String)];
  if (socket !== undefined && socket !== null) {
    if (typeof socket !== "string" || socket === "") {
      return Promise.reject(new Error("runCli: socket must be a non-empty path string"));
    }
    argv.push("--socket", socket);
  }

  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [cliJs(), ...argv], {
      cwd: cwd ?? process.cwd(),
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killed = false;

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));

    const timer = setTimeout(() => {
      killed = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: killed ? -1 : code, signal: signal ?? null, stdout, stderr, killed });
    };

    proc.on("error", (error) => {
      stderr += `\n${error.message}`;
      finish(-2, null);
    });
    proc.on("close", (code, signal) => finish(code, signal));
  });
}
