// Visible smoke test (SPEC.md section 2).
//
// `npm test` builds first and then runs this file. The test:
//
//   1. makes a short temporary directory,
//   2. starts tools/fake-device.mjs and waits for its `listening` line,
//   3. starts dist/daemon.js with the test clock against that device,
//   4. connects a client, sends `hello` and `status`, and checks the reply shapes,
//   5. stops the daemon with SIGTERM and expects exit code 0 within 3 s.
//
// Every wait is bounded: a daemon that exits early or never opens its socket
// fails this test within a few seconds, with the daemon's stderr in the message,
// instead of hanging. Both child processes and the temporary directory are always
// cleaned up, also when an assertion fails.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_CLOCK = 1797163200000; // 2026-12-12T12:00:00Z

// SPEC.md section 8.2: the phase is exactly one of these strings.
const PHASES = new Set([
  "charging",
  "holding",
  "sailing",
  "on-battery",
  "paused",
  "heat-hold",
  "device-error",
  "starting",
]);

const START_BUDGET_MS = 6000; // device listening + daemon socket ready
const REPLY_TIMEOUT_MS = 2000; // one client reply
const STOP_BUDGET_MS = 3000; // SIGTERM to exit
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start a node program and keep its output; `exitInfo` is set once it exits. */
function startNode(script, args) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const proc = { child, stdout: "", stderr: "", exitInfo: null, spawnError: null };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    proc.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    proc.stderr += chunk;
  });
  proc.exited = new Promise((resolve) => {
    const settle = (info) => {
      if (proc.exitInfo === null) {
        proc.exitInfo = info;
        resolve(info);
      }
    };
    child.once("error", (err) => {
      proc.spawnError = err;
      settle({ code: null, signal: null });
    });
    child.once("exit", (code, signal) => settle({ code, signal }));
  });
  return proc;
}

function stderrOf(proc) {
  const text = proc.stderr.trim();
  return text === "" ? "(stderr was empty)" : text;
}

function describeExit(what, proc) {
  const info = proc.exitInfo ?? { code: null, signal: null };
  const how = info.signal ? `signal ${info.signal}` : `code ${info.code}`;
  const spawn = proc.spawnError ? `\n--- spawn error ---\n${proc.spawnError.message}` : "";
  return `${what} exited with ${how} before it was ready.${spawn}\n--- ${what} stderr ---\n${stderrOf(proc)}`;
}

/** Wait until the program prints a line starting with `prefix`. */
async function waitForStdout(proc, prefix, what, deadline) {
  while (Date.now() < deadline) {
    if (proc.stdout.split("\n").some((line) => line.startsWith(prefix))) return;
    if (proc.exitInfo !== null) throw new Error(describeExit(what, proc));
    await sleep(10);
  }
  throw new Error(
    `${what} did not print "${prefix}" within ${START_BUDGET_MS} ms.\n` +
      `--- ${what} stdout ---\n${proc.stdout.trim() || "(empty)"}\n` +
      `--- ${what} stderr ---\n${stderrOf(proc)}`,
  );
}

/** Connect once; rejects when the socket is missing, refused or gone. */
function connectOnce(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const onError = (err) => {
      socket.destroy();
      reject(err);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      socket.on("error", () => {}); // later errors surface as a close
      resolve(socket);
    });
  });
}

/** Connect to the daemon socket, retrying until `deadline`, giving up at once if it exits. */
async function connectToDaemon(daemon, socketPath, deadline) {
  let lastError = null;
  while (Date.now() < deadline) {
    if (daemon.exitInfo !== null) throw new Error(describeExit("dist/daemon.js", daemon));
    try {
      return await connectOnce(socketPath);
    } catch (err) {
      lastError = err;
      await sleep(20);
    }
  }
  throw new Error(
    `dist/daemon.js did not accept a client on ${socketPath} within ${START_BUDGET_MS} ms ` +
      `(last error: ${lastError?.message ?? "none"}).\n--- dist/daemon.js stderr ---\n${stderrOf(daemon)}`,
  );
}

/** A tiny JSON-lines client: one reply per request, in request order. */
function makeClient(socket) {
  socket.setEncoding("utf8");
  let buffer = "";
  const lines = [];
  const waiters = [];
  let closed = null;

  const deliver = (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  };

  socket.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      deliver(line);
    }
  });
  socket.on("close", () => {
    closed = "the daemon closed the connection";
    while (waiters.length > 0) waiters.shift()(null);
  });

  return {
    socket,
    send(message) {
      socket.write(`${JSON.stringify(message)}\n`);
    },
    nextLine(timeoutMs) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      if (closed !== null) return Promise.reject(new Error(closed));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`no reply from the daemon within ${timeoutMs} ms`));
        }, timeoutMs);
        const waiter = (line) => {
          clearTimeout(timer);
          if (line === null) reject(new Error(closed ?? "the daemon closed the connection"));
          else resolve(line);
        };
        waiters.push(waiter);
      });
    },
    async request(message) {
      this.send(message);
      const line = await this.nextLine(REPLY_TIMEOUT_MS);
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`the daemon sent a line that is not JSON: ${JSON.stringify(line)}`);
      }
    },
    close() {
      socket.destroy();
    },
  };
}

/** Send a signal and wait for the exit, escalating to SIGKILL if the budget runs out. */
async function stopProcess(proc, budgetMs, signal = "SIGTERM") {
  if (proc.exitInfo !== null) return proc.exitInfo;
  proc.child.kill(signal);
  const info = await Promise.race([proc.exited, sleep(budgetMs).then(() => null)]);
  if (info !== null) return info;
  proc.child.kill("SIGKILL");
  await Promise.race([proc.exited, sleep(1000)]);
  return { ...(proc.exitInfo ?? { code: null, signal: null }), timeout: true };
}

test("smoke: hello, status and a clean SIGTERM shutdown", { timeout: 20000 }, async (t) => {
  const deadline = Date.now() + START_BUDGET_MS;

  // Cleanup runs in reverse order: client, daemon, device, temporary directory.
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try {
        await step();
      } catch {
        // cleanup must never hide the real failure
      }
    }
  });

  const dir = await fs.mkdtemp("/tmp/bl-");
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));

  const deviceSocket = path.join(dir, "dev.sock");
  const device = startNode(path.join(ROOT, "tools", "fake-device.mjs"), ["--socket", deviceSocket, "--level", "60"]);
  cleanup.push(() => stopProcess(device, 1000));
  await waitForStdout(device, "listening", "tools/fake-device.mjs", deadline);

  const daemonSocket = path.join(dir, "d.sock");
  const daemon = startNode(path.join(ROOT, "dist", "daemon.js"), [
    "--socket",
    daemonSocket,
    "--state",
    path.join(dir, "state"),
    "--device",
    deviceSocket,
    "--test-clock",
    String(TEST_CLOCK),
  ]);
  cleanup.push(() => stopProcess(daemon, 1000));

  const socket = await connectToDaemon(daemon, daemonSocket, deadline);
  const client = makeClient(socket);
  cleanup.push(() => client.close());

  const hello = await client.request({ id: 1, cmd: "hello", args: { version: 1 } });
  assert.equal(hello.id, 1, `the reply must echo the request id: ${JSON.stringify(hello)}`);
  assert.equal(hello.ok, true, `hello failed: ${JSON.stringify(hello)}`);
  assert.deepEqual(hello.result, { version: 1, daemon: "ballast" });

  const status = await client.request({ id: 2, cmd: "status" });
  assert.equal(status.id, 2, `the reply must echo the request id: ${JSON.stringify(status)}`);
  assert.equal(status.ok, true, `status failed: ${JSON.stringify(status)}`);
  assert.ok(
    PHASES.has(status.result.phase),
    `status.phase is ${JSON.stringify(status.result.phase)}, which is not one of ${[...PHASES].join(", ")}`,
  );

  client.close();
  const info = await stopProcess(daemon, STOP_BUDGET_MS);
  assert.notEqual(info.timeout, true, `the daemon did not exit within ${STOP_BUDGET_MS} ms of SIGTERM`);
  assert.equal(info.code, 0, `SIGTERM must exit with code 0, got ${JSON.stringify(info)}`);
});
