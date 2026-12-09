// End-to-end tests for the daemon wiring (SPEC.md §3, §4, §6, §7, §10, §12.3).
//
// These start the built `dist/daemon.js` as a real process against
// `tools/fake-device.mjs` with `--test-clock`, and against a small in-process
// device that can stop answering `read` for the §7 device-error path. They check
// the flows that no single module owns:
//
//   - the §8.6 hold bands over `clock.advance`, and one poll per 2000 ms step;
//   - a top-up that starts at `startAt` and ends at `leaveAt`, with the §11.5
//     event order and `state.json` written on every change;
//   - §7: three timeouts open `device-error`, the §7.1 backoff instants are hit
//     exactly, and a good attempt recovers with `device-ok`;
//   - restart restores mode, target and rate from `state.json`;
//   - SIGTERM hands the controls back and exits 0 within 2 s;
//   - a second daemon on a live socket exits 1, and a stale socket file is
//     replaced.
//
// Every wait is bounded, every child process is stopped, and every temporary
// directory (including the socket) is removed when its test ends.
//
// Extreme inputs kept in mind here: a device that never answers, a socket file
// with no listener, a daemon that is already running, advances that stop just
// short of a poll instant, and shutdown while the clock is paused.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** SPEC §3 / the hidden suite: 2026-12-13T12:00:00Z. */
const T0 = 1797163200000;

/** SPEC §8.2: the phase is exactly one of these strings. */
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

const START_BUDGET_MS = 6000;
const STOP_BUDGET_MS = 3000;
const REPLY_TIMEOUT_MS = 15000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------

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
  return `${what} exited with ${how} before it was ready.\n--- ${what} stderr ---\n${stderrOf(proc)}`;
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
      `--- ${what} stderr ---\n${stderrOf(proc)}`,
  );
}

/** Send a signal and wait for the exit, escalating to SIGKILL if the budget runs out. */
async function stopProcess(proc, budgetMs, signal = "SIGTERM") {
  if (proc.exitInfo !== null) return proc.exitInfo;
  const signalledAt = Date.now();
  proc.child.kill(signal);
  const info = await Promise.race([proc.exited, sleep(budgetMs).then(() => null)]);
  if (info !== null) return { ...info, ms: Date.now() - signalledAt };
  proc.child.kill("SIGKILL");
  await Promise.race([proc.exited, sleep(1000)]);
  return { ...(proc.exitInfo ?? { code: null, signal: null }), timeout: true };
}

// ---------------------------------------------------------------------------
// A tiny JSON-lines client (§12.1)
// ---------------------------------------------------------------------------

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
    async request(message, timeoutMs = REPLY_TIMEOUT_MS) {
      this.send(message);
      const line = await this.nextLine(timeoutMs);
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

async function connectDaemon(proc, socketPath, deadline) {
  let lastError = null;
  while (Date.now() < deadline) {
    if (proc.exitInfo !== null) throw new Error(describeExit("dist/daemon.js", proc));
    try {
      return await connectOnce(socketPath);
    } catch (err) {
      lastError = err;
      await sleep(20);
    }
  }
  throw new Error(
    `dist/daemon.js did not accept a client on ${socketPath} within ${START_BUDGET_MS} ms ` +
      `(last error: ${lastError?.message ?? "none"}).\n--- dist/daemon.js stderr ---\n${stderrOf(proc)}`,
  );
}

/**
 * Connect and wait until the daemon answers `status` with a phase other than
 * `starting` (SPEC §4.1: the k = 0 poll has run).
 */
async function waitReady(proc, socketPath) {
  const deadline = Date.now() + START_BUDGET_MS;
  for (;;) {
    const socket = await connectDaemon(proc, socketPath, deadline);
    const client = makeClient(socket);
    try {
      const reply = await client.request({ id: 1, cmd: "status" });
      if (reply.ok === true && PHASES.has(reply.result.phase) && reply.result.phase !== "starting") {
        return client;
      }
    } catch {
      // Not ready yet; try again on a fresh connection.
    }
    client.close();
    if (Date.now() >= deadline) {
      throw new Error(
        `dist/daemon.js never left phase "starting".\n--- dist/daemon.js stderr ---\n${stderrOf(proc)}`,
      );
    }
    await sleep(25);
  }
}

/** Start dist/daemon.js and wait until it is ready; returns the client too. */
async function startDaemon(options) {
  const socket = options.socket ?? path.join(options.dir, "d.sock");
  const stateDir = options.stateDir ?? path.join(options.dir, "state");
  const args = ["--socket", socket, "--state", stateDir, "--device", options.deviceSocket];
  if (options.clock !== null) args.push("--test-clock", String(options.clock ?? T0));
  args.push(...(options.extraArgs ?? []));
  return startDaemonArgs(args, socket, stateDir);
}

async function startDaemonArgs(args, socket, stateDir) {
  const proc = startNode(path.join(ROOT, "dist", "daemon.js"), args);
  const client = await waitReady(proc, socket);
  return { proc, socket, stateDir, client };
}

async function startFakeDevice(dir, extraArgs = []) {
  const socket = path.join(dir, "dev.sock");
  const proc = startNode(path.join(ROOT, "tools", "fake-device.mjs"), [
    "--socket",
    socket,
    ...extraArgs,
  ]);
  await waitForStdout(proc, "listening", "tools/fake-device.mjs", Date.now() + START_BUDGET_MS);
  return { proc, socket };
}

// ---------------------------------------------------------------------------
// Talking to the fake device directly (its test-only `set` op, and `read`)
// ---------------------------------------------------------------------------

async function deviceExchange(deviceSocket, request) {
  const socket = await connectOnce(deviceSocket);
  socket.setEncoding("utf8");
  try {
    return await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("the device did not answer")), 2000);
      socket.on("data", (chunk) => {
        buffer += chunk;
        const index = buffer.indexOf("\n");
        if (index < 0) return;
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buffer.slice(0, index)));
        } catch (err) {
          reject(err);
        }
      });
      socket.on("error", reject);
      socket.write(`${JSON.stringify({ id: 1, ...request })}\n`);
    });
  } finally {
    socket.destroy();
  }
}

async function deviceSet(deviceSocket, patch) {
  const reply = await deviceExchange(deviceSocket, { op: "set", ...patch });
  assert.equal(reply.ok, true, `the fake device rejected set ${JSON.stringify(patch)}`);
}

// ---------------------------------------------------------------------------
// An in-process device that can stop answering reads (§6.2 timeout path)
// ---------------------------------------------------------------------------

function startFaultDevice(options = {}) {
  const socketPath = options.socketPath;
  const state = {
    seq: 0,
    level: options.level ?? 60,
    plugged: true,
    charging: options.charging ?? true,
    adapter: options.adapter ?? true,
    tempC: 30,
  };
  /** Control ops received, in arrival order: {op, on} (+ `ok` when it failed). */
  const commands = [];
  let reads = 0;
  let ignoreReads = false;
  /** How many of the next control commands to answer with `{ok: false}`. */
  let failControls = 0;
  const connections = new Set();

  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.setEncoding("utf8");
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          continue;
        }
        if (request === null || typeof request !== "object") continue;
        handle(socket, request);
      }
    });
  });

  function handle(socket, request) {
    const id = request.id === undefined ? null : request.id;
    if (request.op === "read") {
      reads += 1;
      // The fault: never answer. The daemon's 500 ms real-time timeout fires and
      // it drops the connection.
      if (ignoreReads) return;
      state.seq += 1;
      socket.write(
        `${JSON.stringify({
          id,
          ok: true,
          seq: state.seq,
          level: state.level,
          raw: state.level - 2,
          plugged: state.plugged,
          charging: state.charging,
          adapter: state.adapter,
          tempC: state.tempC,
          adapterW: 60,
          currentMa: 0,
        })}\n`,
      );
      return;
    }
    if (request.op === "charge" || request.op === "adapter") {
      const on = request.on === true;
      if (failControls > 0) {
        // The fault: the command is refused and the device keeps its control.
        failControls -= 1;
        commands.push({ op: request.op, on, ok: false });
        socket.write(`${JSON.stringify({ id, ok: false })}\n`);
        return;
      }
      if (request.op === "charge") state.charging = on;
      else state.adapter = on;
      commands.push({ op: request.op, on });
      socket.write(`${JSON.stringify({ id, ok: true })}\n`);
      return;
    }
    socket.write(`${JSON.stringify({ id, ok: false })}\n`);
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve({
        socketPath,
        state,
        commands,
        get reads() {
          return reads;
        },
        setIgnoreReads(value) {
          ignoreReads = value;
        },
        failNextControls(count) {
          failControls = count;
        },
        async close() {
          for (const socket of connections) socket.destroy();
          connections.clear();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Reading the state directory (§11)
// ---------------------------------------------------------------------------

async function readJsonFile(file) {
  const text = await fs.readFile(file, "utf8");
  return JSON.parse(text);
}

async function readEvents(stateDir) {
  try {
    const text = await fs.readFile(path.join(stateDir, "events.jsonl"), "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/** A fresh temp dir plus the cleanup every test needs (reverse order). */
async function fixture(t) {
  const dir = await fs.mkdtemp("/tmp/bl-ref-");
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
  const track = (fn) => cleanup.push(fn);
  return { dir, track };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("daemon: the §8.6 hold bands send one command set per band change", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFakeDevice(dir, ["--level", "50"]);
  track(() => stopProcess(device.proc, 1000));
  const daemon = await startDaemon({ dir, deviceSocket: device.socket });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  // Poll k = 0: level 50 with both controls already on wants them; nothing changes.
  let status = (await client.request({ id: 1, cmd: "status" })).result;
  assert.equal(status.phase, "charging", `phase after the first poll: ${JSON.stringify(status)}`);
  assert.equal(status.target, 60);
  assert.equal(status.level, 50);

  const advance = async (ms) => {
    const reply = await client.request({ id: 2, cmd: "clock.advance", args: { ms } });
    assert.equal(reply.ok, true, `clock.advance failed: ${JSON.stringify(reply)}`);
    return reply.result.now;
  };

  // 66 > target + 2 from the `none`/`charge` memory: sail (charge off, adapter off).
  await deviceSet(device.socket, { level: 66 });
  assert.equal(await advance(2000), T0 + 2000);
  status = (await client.request({ id: 3, cmd: "status" })).result;
  assert.equal(status.phase, "sailing", `phase at 66: ${JSON.stringify(status)}`);

  // Sailing is sticky while level > 60: 61 stays sailing and sends nothing.
  await deviceSet(device.socket, { level: 61 });
  await advance(2000);
  status = (await client.request({ id: 4, cmd: "status" })).result;
  assert.equal(status.phase, "sailing", `sticky sail at 61: ${JSON.stringify(status)}`);

  // 58 > 60 is false, so the sticky sail ends; 58 is inside the band: hold.
  await deviceSet(device.socket, { level: 58 });
  await advance(2000);
  status = (await client.request({ id: 5, cmd: "status" })).result;
  assert.equal(status.phase, "holding", `hold at 58: ${JSON.stringify(status)}`);

  // 54 <= 60 - 5: charge again.
  await deviceSet(device.socket, { level: 54 });
  await advance(2000);
  status = (await client.request({ id: 6, cmd: "status" })).result;
  assert.equal(status.phase, "charging", `charge at 54: ${JSON.stringify(status)}`);

  // One poll per 2000 ms of clock time: five reads for k = 0..4.
  const read = await deviceExchange(device.socket, { op: "read" });
  assert.equal(read.seq, 6, `the device was read 5 times by the daemon (seq would be 6) plus this one`);

  const events = await readEvents(daemon.stateDir);
  const phases = events.filter((event) => event.type === "phase").map((event) => event.phase);
  assert.deepEqual(phases, ["charging", "sailing", "holding", "charging"]);
  assert.deepEqual(
    events.filter((event) => event.type === "phase").map((event) => event.t),
    [T0, T0 + 2000, T0 + 6000, T0 + 8000],
  );
});

test("daemon: a top-up starts at startAt and ends at leaveAt in the §11.5 order", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 70 });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  // UTC 2026-12-14 07:30 with level 70: lead 20 min, so startAt is 07:10.
  const schedule = await request("schedule.set", { leave: { mon: "07:30" } });
  const leaveAt = Date.UTC(2026, 11, 14, 7, 30, 0);
  const startAt = leaveAt - 20 * 60000;
  assert.deepEqual(schedule.next, { leaveAt, startAt, target: 90 });

  // Level 70 > target + 2: the first poll sails and turns both controls off.
  let status = await request("status", {});
  assert.equal(status.phase, "sailing");
  assert.deepEqual(device.commands, [
    { op: "charge", on: false },
    { op: "adapter", on: false },
  ]);

  // Land 2 s before startAt, then advance onto it: the poll's schedule check
  // starts the top-up.
  const jumped = await request("clock.jump", { ms: startAt - 2000 - T0 });
  assert.equal(jumped.now, startAt - 2000);

  const advanced = await request("clock.advance", { ms: 2000 });
  assert.equal(advanced.now, startAt);

  status = await request("status", {});
  assert.equal(status.mode, "topup", `mode after startAt: ${JSON.stringify(status)}`);
  assert.equal(status.phase, "charging", `phase after startAt: ${JSON.stringify(status)}`);

  // §10.5: the top-up's follow-up pass sends the pair before the reply, even
  // though the last reading still showed the controls off.
  assert.deepEqual(device.commands.slice(2), [
    { op: "charge", on: true },
    { op: "adapter", on: true },
  ]);

  let events = await readEvents(daemon.stateDir);
  let tail = events.slice(-3);
  assert.deepEqual(
    tail.map((event) => event.type),
    ["topup-start", "mode", "phase"],
  );
  assert.deepEqual(tail[0], { type: "topup-start", leaveAt, startAt, t: startAt });
  assert.deepEqual(tail[1], { type: "mode", mode: "topup", prev: "hold", t: startAt });
  assert.deepEqual(tail[2], { type: "phase", phase: "charging", prev: "sailing", t: startAt });

  const stateDuring = await readJsonFile(path.join(daemon.stateDir, "state.json"));
  assert.equal(stateDuring.mode, "topup");
  assert.equal(stateDuring.prevMode, "hold");

  // Land 2 s before leaveAt, then advance onto it: the check ends the top-up.
  const jumped2 = await request("clock.jump", { ms: leaveAt - 2000 - startAt });
  assert.equal(jumped2.now, leaveAt - 2000);
  await request("clock.advance", { ms: 2000 });

  status = await request("status", {});
  assert.equal(status.mode, "hold", `mode after leaveAt: ${JSON.stringify(status)}`);

  // The restored `hold` at level 70 sails again, before the reply.
  assert.deepEqual(device.commands.slice(4), [
    { op: "charge", on: false },
    { op: "adapter", on: false },
  ]);

  events = await readEvents(daemon.stateDir);
  tail = events.slice(-3);
  assert.deepEqual(
    tail.map((event) => event.type),
    ["topup-end", "mode", "phase"],
  );
  assert.deepEqual(tail[0], { type: "topup-end", leaveAt, reason: "leave", t: leaveAt });
  assert.deepEqual(tail[1], { type: "mode", mode: "hold", prev: "topup", t: leaveAt });
  assert.equal(tail[2].t, leaveAt);

  const stateAfter = await readJsonFile(path.join(daemon.stateDir, "state.json"));
  assert.deepEqual(stateAfter.lastSchedule, { leaveAt, result: "done" });
  assert.equal(stateAfter.mode, "hold");
});

test("daemon: three timeouts open device-error and the §7.1 backoff instants are hit", { timeout: 40000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 60 });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  let status = await request("status", {});
  assert.equal(status.device.ok, true);
  assert.equal(status.level, 60);

  // The device stops answering reads. Three bad readings in a row (§6.4, §7).
  device.setIgnoreReads(true);
  await request("clock.advance", { ms: 2000 });
  await request("clock.advance", { ms: 2000 });

  // E is the third failing poll instant, T0 + 6000.
  const entered = await request("clock.advance", { ms: 2000 });
  assert.equal(entered.now, T0 + 6000);

  status = await request("status", {});
  assert.equal(status.phase, "device-error", `phase after 3 timeouts: ${JSON.stringify(status)}`);
  assert.equal(status.device.ok, false);
  assert.equal(status.device.failures, 3);
  assert.equal(status.level, 60, "the last good reading is still reported");

  // §7 step 2: the fail-safe sends charge on then adapter on, unconditionally.
  assert.deepEqual(device.commands.slice(-2), [
    { op: "charge", on: true },
    { op: "adapter", on: true },
  ]);

  // §7.1: the first attempt is at E + 2000.
  await request("clock.advance", { ms: 2000 });
  status = await request("status", {});
  assert.equal(status.device.failures, 4, "attempt 1 at E + 2000");

  // Nothing at E + 2000..E + 5999, then attempt 2 at E + 6000.
  await request("clock.advance", { ms: 3999 });
  status = await request("status", {});
  assert.equal(status.device.failures, 4, "no attempt before E + 6000");
  await request("clock.advance", { ms: 1 });
  status = await request("status", {});
  assert.equal(status.device.failures, 5, "attempt 2 at E + 6000");

  // Attempt 3 at E + 14000.
  await request("clock.advance", { ms: 7999 });
  status = await request("status", {});
  assert.equal(status.device.failures, 5, "no attempt before E + 14000");
  await request("clock.advance", { ms: 1 });
  status = await request("status", {});
  assert.equal(status.device.failures, 6, "attempt 3 at E + 14000");

  // The device answers again: the attempt at E + 30000 recovers.
  device.setIgnoreReads(false);
  await request("clock.advance", { ms: 16000 });
  status = await request("status", {});
  assert.notEqual(status.phase, "device-error", `phase after recovery: ${JSON.stringify(status)}`);
  assert.equal(status.device.ok, true);
  assert.equal(status.device.failures, 0);
  assert.equal(status.device.lastOkAt, T0 + 6000 + 30000);

  const errors = (await readEvents(daemon.stateDir)).filter((event) => event.type.startsWith("device"));
  assert.deepEqual(errors, [
    { type: "device-error", reason: "timeout", t: T0 + 6000 },
    { type: "device-ok", t: T0 + 36000 },
  ]);
});

test("daemon: restart restores mode, target and rate from state.json", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFakeDevice(dir, ["--level", "50", "--charge-per-read", "1"]);
  track(() => stopProcess(device.proc, 1000));
  let daemon = await startDaemon({ dir, deviceSocket: device.socket });
  track(() => daemon.client.close());
  t.after(async () => {
    if (daemon.proc.exitInfo === null) await stopProcess(daemon.proc, 1000);
  });

  const request = async (cmd, args) => {
    const reply = await daemon.client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  const modeReply = await request("mode", { mode: "hold", target: 70 });
  assert.deepEqual(modeReply, { mode: "hold", target: 70 });

  // The k = 0 read reports level 51 (physics applies before the reply) and sets
  // the §9 mark; four more polls report 52..55, so four rate samples land.
  for (let step = 0; step < 4; step += 1) {
    await request("clock.advance", { ms: 2000 });
  }

  const before = await readJsonFile(path.join(daemon.stateDir, "state.json"));
  assert.equal(before.mode, "hold");
  assert.equal(before.target, 70);
  assert.equal(before.rate.updates, 4, `rate after four polls: ${JSON.stringify(before.rate)}`);
  assert.equal(typeof before.rate.ewma, "number");

  // Stop and start again on the same state directory and socket.
  const stopped = await stopProcess(daemon.proc, STOP_BUDGET_MS);
  assert.equal(stopped.code, 0, `SIGTERM exit: ${JSON.stringify(stopped)}`);
  daemon.client.close();

  const restartedSocket = daemon.socket;
  const restartedState = daemon.stateDir;
  daemon = await startDaemonArgs(
    [
      "--socket",
      restartedSocket,
      "--state",
      restartedState,
      "--device",
      device.socket,
      "--test-clock",
      String(T0),
    ],
    restartedSocket,
    restartedState,
  );
  track(() => daemon.client.close());
  track(() => stopProcess(daemon.proc, 1000));

  const status = await request("status", {});
  assert.equal(status.mode, "hold", `mode after restart: ${JSON.stringify(status)}`);
  assert.equal(status.target, 70, `target after restart: ${JSON.stringify(status)}`);

  const after = await readJsonFile(path.join(restartedState, "state.json"));
  assert.deepEqual(after, before, "a restart leaves state.json unchanged");

  // The fresh run's runtime state starts over (§8.2): the last phase event of
  // the log comes from this run and rises from `starting`, at the new clock.
  const phaseEvents = (await readEvents(restartedState)).filter((event) => event.type === "phase");
  assert.equal(phaseEvents.at(-1).prev, "starting", "a restart begins again at phase starting");
  assert.equal(phaseEvents.at(-1).t, T0, "the fresh run starts its clock at --test-clock again");
});

test("daemon: pause hands off once and resume takes the controls back", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  // The controls start off/on so that pause has something to send and §8.6's
  // "compare with the reading" rule is visible.
  const device = await startFaultDevice({
    socketPath: path.join(dir, "dev.sock"),
    level: 60,
    charging: false,
    adapter: true,
  });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  // Holding at 60 with the controls already as it wants them: no commands.
  assert.equal((await request("status", {})).phase, "holding");
  assert.deepEqual(device.commands, []);

  // §8.4: entering pause sends the pair it needs, once.
  assert.deepEqual(await request("mode", { mode: "pause" }), { mode: "pause", target: 60 });
  assert.equal((await request("status", {})).phase, "paused");
  assert.deepEqual(device.commands, [{ op: "charge", on: true }]);

  // While the phase stays paused the daemon sends nothing at all, even when the
  // device's controls change underneath it.
  await request("clock.advance", { ms: 2000 });
  device.state.adapter = false;
  await request("clock.advance", { ms: 2000 });
  assert.equal((await request("status", {})).phase, "paused");
  assert.deepEqual(
    device.commands,
    [{ op: "charge", on: true }],
    "no commands are sent while the phase stays paused",
  );

  // Resume: the hold band applies again and sends what differs from the reading.
  assert.deepEqual(await request("mode", { mode: "hold" }), { mode: "hold", target: 60 });
  assert.equal((await request("status", {})).phase, "holding");
  assert.deepEqual(device.commands.slice(1), [
    { op: "charge", on: false },
    { op: "adapter", on: true },
  ]);

  const phases = (await readEvents(daemon.stateDir))
    .filter((event) => event.type === "phase")
    .map((event) => [event.phase, event.prev]);
  assert.deepEqual(phases, [
    ["holding", "starting"],
    ["paused", "holding"],
    ["holding", "paused"],
  ]);
});

test("daemon: mode full sends its commands before the reply", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  // Level 95 > target + 2: the first poll sails and turns both controls off.
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 95 });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  assert.equal((await request("status", {})).phase, "sailing");
  assert.deepEqual(device.commands, [
    { op: "charge", on: false },
    { op: "adapter", on: false },
  ]);

  // §8.5: the follow-up pass runs before the reply and sends what `full` wants.
  // No clock.advance here, so no new reading can explain the commands: they must
  // come from the pass itself.
  const before = device.commands.length;
  assert.deepEqual(await request("mode", { mode: "full" }), { mode: "full", target: 60 });
  assert.deepEqual(device.commands.slice(before), [
    { op: "charge", on: true },
    { op: "adapter", on: true },
  ]);
  assert.deepEqual(
    { charging: device.state.charging, adapter: device.state.adapter },
    { charging: true, adapter: true },
    "the device has the controls when the reply arrives",
  );
  assert.equal((await request("status", {})).phase, "charging");
});

test("daemon: the target-only mode hold sends the new band's commands before the reply", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  // Level 64 > target + 2 (60 + 2): the first poll sails.
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 64 });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  assert.equal((await request("status", {})).phase, "sailing");
  assert.deepEqual(device.commands, [
    { op: "charge", on: false },
    { op: "adapter", on: false },
  ]);

  // A target-only change keeps the mode, so no `mode` event; but the follow-up
  // pass applies the new band before the reply: 64 <= 70 - 5 charges.
  const before = device.commands.length;
  assert.deepEqual(await request("mode", { mode: "hold", target: 70 }), { mode: "hold", target: 70 });
  assert.deepEqual(device.commands.slice(before), [
    { op: "charge", on: true },
    { op: "adapter", on: true },
  ]);
  assert.equal((await request("status", {})).phase, "charging");

  const state = await readJsonFile(path.join(daemon.stateDir, "state.json"));
  assert.equal(state.target, 70, `state.json target after the change: ${JSON.stringify(state)}`);
  const modes = (await readEvents(daemon.stateDir)).filter((event) => event.type === "mode");
  assert.deepEqual(modes, [], "a target-only change logs no mode event");
});

test("daemon: entering pause sends the pair before the reply, once per entry", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  // The controls start on, so holding turns the charge control off first: the
  // reading then still shows it on, which is what used to swallow the pair.
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 60 });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  // Holding at 60 sends charge off (the adapter is already on).
  assert.equal((await request("status", {})).phase, "holding");
  assert.deepEqual(device.commands, [{ op: "charge", on: false }]);

  // §8.4: entering pause sends the pair it needs, before the reply.
  let before = device.commands.length;
  assert.deepEqual(await request("mode", { mode: "pause" }), { mode: "pause", target: 60 });
  assert.deepEqual(device.commands.slice(before), [{ op: "charge", on: true }]);
  assert.equal((await request("status", {})).phase, "paused");

  // Once only: a poll while the phase stays paused sends nothing again.
  await request("clock.advance", { ms: 2000 });
  assert.equal(device.commands.length, before + 1, "the pause pair is not re-sent");

  // Entering pause from sailing sends both, because both are off by then.
  await request("mode", { mode: "hold" }); // resume: holding turns charge off
  device.state.level = 95;
  await request("clock.advance", { ms: 2000 }); // level 95 sails: adapter off
  assert.equal((await request("status", {})).phase, "sailing");
  before = device.commands.length;
  await request("mode", { mode: "pause" });
  assert.deepEqual(device.commands.slice(before), [
    { op: "charge", on: true },
    { op: "adapter", on: true },
  ]);
  assert.equal((await request("status", {})).phase, "paused");
  await request("clock.advance", { ms: 2000 });
  assert.equal(device.commands.length, before + 2, "nothing more while paused");

  const phases = (await readEvents(daemon.stateDir))
    .filter((event) => event.type === "phase")
    .map((event) => [event.phase, event.prev]);
  assert.deepEqual(phases, [
    ["holding", "starting"],
    ["paused", "holding"],
    ["holding", "paused"],
    ["sailing", "holding"],
    ["paused", "sailing"],
  ]);
});

test("daemon: a refused control command is not recorded and is retried", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 95 });
  track(() => device.close());
  // The first control command of the run is refused by the device (§8.2: a
  // failure is not reflected in the reading, so a later pass sends it again).
  device.failNextControls(1);
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());
  const client = daemon.client;

  const request = async (cmd, args) => {
    const reply = await client.request({ id: 1, cmd, args });
    assert.equal(reply.ok, true, `${cmd} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };

  // The sail wants charge off then adapter off; the charge command fails, the
  // adapter one still goes out.
  assert.equal((await request("status", {})).phase, "sailing");
  assert.deepEqual(device.commands, [
    { op: "charge", on: false, ok: false },
    { op: "adapter", on: false },
  ]);
  assert.equal(device.state.charging, true, "the refused command changed nothing");

  // The next poll sees the device still charging and sends the command again.
  await request("clock.advance", { ms: 2000 });
  assert.deepEqual(device.commands.slice(2), [{ op: "charge", on: false }]);
  assert.equal(device.state.charging, false);
});

test("daemon: SIGTERM hands the controls back and exits 0 within 2 s", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFakeDevice(dir, ["--level", "60"]);
  track(() => stopProcess(device.proc, 1000));
  const daemon = await startDaemon({ dir, deviceSocket: device.socket });
  track(() => daemon.client.close());
  track(() => stopProcess(daemon.proc, 1000));

  // The hold band at 60 wants charge off: the device ends up with charging off.
  const before = await deviceExchange(device.socket, { op: "read" });
  assert.equal(before.charging, false, `charge control before SIGTERM: ${JSON.stringify(before)}`);

  const stopped = await stopProcess(daemon.proc, STOP_BUDGET_MS);
  assert.notEqual(stopped.timeout, true, "the daemon exited within 3 s of SIGTERM");
  assert.equal(stopped.code, 0, `SIGTERM exit: ${JSON.stringify(stopped)}`);
  assert.ok(stopped.ms < 2000, `SIGTERM took ${stopped.ms} ms, the SPEC allows 2000`);

  // §4.1: charge on, then adapter on, whatever the last reading showed.
  const after = await deviceExchange(device.socket, { op: "read" });
  assert.equal(after.charging, true, `charge control after the hand-back: ${JSON.stringify(after)}`);
  assert.equal(after.adapter, true, `adapter control after the hand-back: ${JSON.stringify(after)}`);

  // §4.1: the socket file this daemon created is gone.
  assert.equal(existsSync(daemon.socket), false, "the daemon removed its socket file");
});

test("daemon: without --test-clock it polls every 2 s of real time", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFaultDevice({ socketPath: path.join(dir, "dev.sock"), level: 60 });
  track(() => device.close());
  const daemon = await startDaemon({ dir, deviceSocket: device.socketPath, clock: null });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());

  // k = 0 at startup, then one poll per 2000 ms of real time (§3).
  const deadline = Date.now() + 10000;
  while (device.reads < 3 && Date.now() < deadline) await sleep(25);
  assert.ok(
    device.reads >= 3,
    `only ${device.reads} device reads in 10 s; SPEC §3 wants one every 2 s of real time`,
  );

  // §3.3: the clock commands need --test-clock.
  const reply = await daemon.client.request({ id: 1, cmd: "clock.advance", args: { ms: 2000 } });
  assert.equal(reply.ok, false, `clock.advance without --test-clock: ${JSON.stringify(reply)}`);
  assert.equal(reply.error.code, "E_BAD_ARGS");
  assert.equal(reply.error.field, "ms");

  const stopped = await stopProcess(daemon.proc, STOP_BUDGET_MS);
  assert.equal(stopped.code, 0, `SIGTERM exit: ${JSON.stringify(stopped)}`);
});

test("daemon: a second daemon on a live socket exits 1", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFakeDevice(dir, ["--level", "60"]);
  track(() => stopProcess(device.proc, 1000));
  const daemon = await startDaemon({ dir, deviceSocket: device.socket });
  track(() => stopProcess(daemon.proc, 1000));
  track(() => daemon.client.close());

  const second = startNode(path.join(ROOT, "dist", "daemon.js"), [
    "--socket",
    daemon.socket,
    "--state",
    path.join(dir, "state-2"),
    "--device",
    device.socket,
    "--test-clock",
    String(T0),
  ]);
  const info = await Promise.race([second.exited, sleep(STOP_BUDGET_MS).then(() => null)]);
  assert.notEqual(info, null, "the second daemon exited instead of hanging");
  assert.equal(info.code, 1, `the second daemon must exit 1: ${JSON.stringify(info)}`);
  assert.notEqual(second.stderr.trim(), "", "the second daemon explains itself on stderr");

  // The first daemon is untouched.
  const reply = await daemon.client.request({ id: 1, cmd: "status" });
  assert.equal(reply.ok, true);
  assert.equal(reply.result.mode, "hold");
});

test("daemon: a stale socket file is replaced at startup", { timeout: 30000 }, async (t) => {
  const { dir, track } = await fixture(t);
  const device = await startFakeDevice(dir, ["--level", "60"]);
  track(() => stopProcess(device.proc, 1000));

  // SIGKILL leaves the socket file behind, with no daemon listening on it.
  const first = await startDaemon({ dir, deviceSocket: device.socket });
  track(() => first.client.close());
  const socket = first.socket;
  const killed = await stopProcess(first.proc, 2000, "SIGKILL");
  assert.notEqual(killed.timeout, true, "SIGKILL ends the first daemon");
  assert.equal(existsSync(socket), true, "SIGKILL leaves the socket file behind");

  // A fresh state dir keeps this about the socket, not the state.
  const second = await startDaemon({
    dir,
    deviceSocket: device.socket,
    socket,
    stateDir: path.join(dir, "state-2"),
  });
  track(() => stopProcess(second.proc, 1000));
  track(() => second.client.close());

  const reply = await second.client.request({ id: 1, cmd: "status" });
  assert.equal(reply.ok, true, `status on the replaced socket: ${JSON.stringify(reply)}`);
  assert.equal(reply.result.target, 60);
});
