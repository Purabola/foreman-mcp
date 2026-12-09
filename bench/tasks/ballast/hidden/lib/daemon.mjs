// Starting and stopping the daemon under test (SPEC.md §4.1).
//
// The daemon is spawned from <ws>/dist/daemon.js with a temp state directory
// and a short socket path. `startDaemon` is ready once a `status` on the socket
// answers and the phase has left "starting".
import { spawn } from "node:child_process";
import net from "node:net";
import { join } from "node:path";
import { T0, daemonJs, sleep, tmpDir } from "./env.mjs";

export const READY_TIMEOUT_MS = 5000; // contract: up to 5 s of real time to become ready
export const PROBE_TIMEOUT_MS = 400; // one status probe on a socket that may still be starting
export const STOP_GRACE_MS = 3000; // a build that ignores SIGTERM must not hang the suite
const PROBE_RETRY_MS = 25;

// Spawned programs get the environment without the caller's node:test marker:
// a daemon started from inside a test session must not look like a test file.
function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

const liveDaemons = new Set();

process.once("exit", () => {
  for (const daemon of liveDaemons) {
    try {
      daemon.proc.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

class Daemon {
  constructor(options) {
    this.proc = options.proc;
    this.socket = options.socket;
    this.stateDir = options.stateDir;
    this.dir = options.dir;
    this.device = options.device;
    this.clock = options.clock;
    this.args = options.args;
    this.argv = options.argv;
    this.exited = options.exited;
    /** {code, signal, ms} once the process is gone, else null. */
    this.exitInfo = null;
    this._stdout = "";
    this._stderr = "";

    options.proc.stdout?.setEncoding("utf8");
    options.proc.stderr?.setEncoding("utf8");
    options.proc.stdout?.on("data", (chunk) => {
      this._stdout = (this._stdout + chunk).slice(-65536);
    });
    options.proc.stderr?.on("data", (chunk) => {
      this._stderr = (this._stderr + chunk).slice(-65536);
    });
    options.exited.then((info) => {
      this.exitInfo = info;
      liveDaemons.delete(this);
    });
    liveDaemons.add(this);
  }

  stdout() {
    return this._stdout;
  }

  stderr() {
    return this._stderr;
  }

  /**
   * Send a signal (SIGTERM by default) and resolve with {code, signal, ms},
   * where ms is the real time from the signal to the exit.
   */
  async stop(signal = "SIGTERM", graceMs = STOP_GRACE_MS) {
    if (this.exitInfo) return { code: this.exitInfo.code, signal: this.exitInfo.signal, ms: 0 };
    const signalledAt = Date.now();
    try {
      this.proc.kill(signal);
    } catch {
      // The process may have exited between the check and the signal.
    }
    let info = await Promise.race([this.exited, sleep(graceMs).then(() => null)]);
    if (info === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      info = await this.exited;
    }
    return { code: info.code, signal: info.signal, ms: Date.now() - signalledAt };
  }

  kill9() {
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }

  /**
   * Start a new process on the same state directory, socket and device.
   * The old process is stopped first when it is still running.
   */
  async restart(extra = {}) {
    if (!this.exitInfo) await this.stop();
    return startDaemon({
      device: this.device,
      clock: this.clock,
      stateDir: this.stateDir,
      socket: this.socket,
      dir: this.dir,
      args: this.args,
      ...extra,
    });
  }
}

function probeStatus(socketPath, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    let settled = false;
    let buffer = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("error", () => finish(null));
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: 1, cmd: "status" })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      const line = buffer.slice(0, index).trim();
      try {
        finish(JSON.parse(line));
      } catch {
        finish(null);
      }
    });
    socket.on("close", () => finish(null));
  });
}

function spawnDaemon(argv, options) {
  const proc = spawn(process.execPath, argv, {
    cwd: options.cwd ?? process.cwd(),
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const spawnedAt = Date.now();
  let spawnError = null;
  proc.on("error", (error) => {
    spawnError = error;
  });
  const exited = new Promise((resolve) => {
    let settled = false;
    const done = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal, ms: Date.now() - spawnedAt });
    };
    proc.once("exit", done);
    proc.once("error", () => done(null, null));
  });
  return { proc, exited, spawnError: () => spawnError };
}

async function waitUntilReady(daemon, spawned, options) {
  const deadline = Date.now() + (options.readyTimeoutMs ?? READY_TIMEOUT_MS);
  let lastProblem = "the socket did not answer";
  while (Date.now() < deadline) {
    const spawnError = spawned.spawnError();
    if (spawnError) {
      throw new Error(`could not spawn ${options.argv[0]} ${options.argv.slice(1).join(" ")}: ${spawnError.message}`);
    }
    if (daemon.exitInfo) {
      throw new Error(
        `the daemon exited before it was ready (code ${daemon.exitInfo.code}, signal ${daemon.exitInfo.signal})\n` +
          `stdout:\n${daemon.stdout()}\nstderr:\n${daemon.stderr()}`,
      );
    }
    const reply = await probeStatus(daemon.socket, PROBE_TIMEOUT_MS);
    if (reply && reply.ok === true) {
      const phase = reply.result?.phase;
      if (typeof phase === "string" && phase !== "starting") return;
      lastProblem = `status reports phase ${JSON.stringify(phase)}`;
    } else if (reply && reply.ok === false) {
      lastProblem = `status replied with an error: ${JSON.stringify(reply.error)}`;
    } else {
      lastProblem = "the socket did not answer a status request";
    }
    await sleep(PROBE_RETRY_MS);
  }
  throw new Error(
    `the daemon was not ready within ${options.readyTimeoutMs ?? READY_TIMEOUT_MS} ms (last: ${lastProblem})\n` +
      `stdout:\n${daemon.stdout()}\nstderr:\n${daemon.stderr()}`,
  );
}

/**
 * Start the daemon.
 *
 * opts: {
 *   device: Device | string     (required) the device, or its socket path
 *   clock: number | null        default T0; null means no --test-clock
 *   stateDir: string            default <tmp>/state
 *   socket: string              default <tmp>/d.sock
 *   dir: string                 default a fresh /tmp/bl-XXXXXX
 *   args: string[]              extra argv after the fixed flags
 *   waitReady: boolean           default true
 *   cwd: string                 default the current working directory
 * }
 */
export async function startDaemon(opts = {}) {
  if (opts === null || typeof opts !== "object" || Array.isArray(opts)) {
    throw new Error("startDaemon(opts) needs an object");
  }
  const device = opts.device;
  const deviceSocket = typeof device === "string" ? device : device?.path;
  if (typeof deviceSocket !== "string" || deviceSocket === "") {
    throw new Error("startDaemon needs {device: <Device>} or {device: '<socket path>'}");
  }

  const dir = opts.dir ?? tmpDir();
  const socket = opts.socket ?? join(dir, "d.sock");
  const stateDir = opts.stateDir ?? join(dir, "state");
  const clock = "clock" in opts ? opts.clock : T0;
  if (clock !== null && !Number.isInteger(clock)) {
    throw new Error(`startDaemon: clock must be an integer epoch ms or null, got ${JSON.stringify(clock)}`);
  }
  const extra = opts.args ?? [];
  if (!Array.isArray(extra)) throw new Error("startDaemon: args must be an array of strings");

  const argv = [
    daemonJs(),
    "--socket",
    socket,
    "--state",
    stateDir,
    "--device",
    deviceSocket,
  ];
  if (clock !== null) argv.push("--test-clock", String(clock));
  argv.push(...extra);

  const spawned = spawnDaemon(argv, opts);
  const daemon = new Daemon({
    proc: spawned.proc,
    socket,
    stateDir,
    dir,
    device,
    clock,
    args: extra,
    argv,
    exited: spawned.exited,
  });

  if (opts.waitReady !== false) {
    try {
      await waitUntilReady(daemon, spawned, { argv, readyTimeoutMs: opts.readyTimeoutMs });
    } catch (error) {
      daemon.kill9();
      throw error;
    }
  }
  return daemon;
}

/**
 * Register things started by a test for cleanup when it ends:
 *   track(t, device, daemon, client)
 * Pass them outer-first (device, then daemon, then client); cleanup runs in
 * reverse, so clients close, then daemons stop, then devices close.
 */
export function track(t, ...things) {
  if (!t || typeof t.after !== "function") {
    throw new Error("track(t, ...things) needs a node:test context that has t.after()");
  }
  const list = things.flat(Infinity).filter((thing) => thing !== null && thing !== undefined);
  t.after(async () => {
    for (const thing of list.slice().reverse()) {
      try {
        if (typeof thing.stop === "function" && thing.proc) {
          if (!thing.exitInfo) await thing.stop();
        } else if (typeof thing.close === "function") {
          await thing.close();
        }
      } catch {
        // Cleanup never fails a test that already passed or failed on its own.
      }
    }
  });
}
