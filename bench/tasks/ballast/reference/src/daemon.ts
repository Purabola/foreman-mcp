/**
 * Daemon entry point (§4.1) and the wiring: startup order, the poll loop, the
 * clock commands (§3), shutdown, and the command handlers that glue the server
 * to core, policy, schedule and persist. Built to `dist/daemon.js`.
 *
 * `main` is the only export: the command map of §12.3 is built inside it, so
 * every handler can close over the `core` of this run.
 *
 * This file contains no rules of its own. Every rule it needs — a poll, a
 * policy pass, a schedule check, a reconciliation, a file write — is a call into
 * the module that owns it; the flows below are the SPEC's own order.
 */

import { existsSync, unlinkSync } from "node:fs";
import * as net from "node:net";

import {
  canRunPolicy,
  createCore,
  nextDueInstant,
  nextGridInstant,
  noteControlSent,
  noteReadAttempt,
} from "./core.js";
import { closeDevice, ensureConnection, readDevice, sendControl } from "./device.js";
import {
  appendEvent,
  ensureStateDir,
  isConfigKey,
  isHHMM,
  isWeekday,
  loadConfig,
  loadStateFile,
  readLastEvents,
  validateConfigValue,
  writeConfig,
  writeState,
} from "./persist.js";
import {
  applyClientMode,
  enterDeviceError,
  exitDeviceError,
  noteAttemptFailed,
  policyPass,
  resetBackoffAnchor,
  sendFailSafe,
} from "./policy.js";
import { updateRate } from "./rate.js";
import { jumpReconcile, nextTopup, scheduleCheck } from "./schedule.js";
import { createServer, serialize } from "./server.js";
import type { ClientServer } from "./server.js";
import { fail, ok } from "./types.js";
import type {
  ClientMode,
  CommandMap,
  ConfigKey,
  ControlSender,
  Event,
  EventBody,
  NextInfo,
  RunPolicy,
  StatusResult,
  Weekday,
} from "./types.js";

/** §3.3: the longest `clock.advance` / `clock.jump` in ms (7 days). */
const CLOCK_LIMIT_MS = 604800000;

/** §4.1 step 3: how long the startup probe waits for a `status` line. */
const SOCKET_PROBE_TIMEOUT_MS = 500;

/** §12.3 `log`: the default and the largest event count. */
const LOG_DEFAULT_COUNT = 20;
const LOG_MAX_COUNT = 1000;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Parses the flags, loads the state, opens the client socket, runs the first
 * poll (§4.1 startup order), then keeps polling (real time) or waits for
 * `clock.*` commands (test clock). Resolves with the process exit code: 0 after
 * SIGTERM or SIGINT, 1 for a live socket on the path or any other fatal startup
 * error, 2 for bad flags.
 */
export async function main(argv: string[]): Promise<number> {
  const parsed = parseFlags(argv);
  if (!parsed.ok) {
    process.stderr.write(`ballast: ${parsed.message}\n`);
    return 2;
  }
  try {
    return await run(parsed.flags);
  } catch (error) {
    process.stderr.write(`ballast: ${describeError(error)}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Flags (§4.1)
// ---------------------------------------------------------------------------

type DaemonFlags = {
  socketPath: string;
  stateDir: string;
  devicePath: string;
  /** `null` without `--test-clock`; the epoch ms of the start otherwise. */
  testClock: number | null;
};

type FlagsResult =
  | { ok: true; flags: DaemonFlags }
  | { ok: false; message: string };

/** §4.1: `--name <value>` pairs; a missing or malformed one is exit 2. */
function parseFlags(argv: string[]): FlagsResult {
  let socketPath: string | null = null;
  let stateDir: string | null = null;
  let devicePath: string | null = null;
  let testClock: number | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index] as string;
    if (
      name !== "--socket" &&
      name !== "--state" &&
      name !== "--device" &&
      name !== "--test-clock"
    ) {
      return { ok: false, message: `unknown argument ${JSON.stringify(name)}` };
    }
    const value = argv[index + 1];
    if (value === undefined || value === "") {
      return { ok: false, message: `${name} needs a value` };
    }
    index += 1;
    if (name === "--socket") {
      socketPath = value;
    } else if (name === "--state") {
      stateDir = value;
    } else if (name === "--device") {
      devicePath = value;
    } else {
      if (!/^-?\d+$/.test(value)) {
        return {
          ok: false,
          message: `--test-clock needs an integer epoch in ms, got ${JSON.stringify(value)}`,
        };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) {
        return { ok: false, message: `--test-clock is out of range: ${value}` };
      }
      testClock = parsed;
    }
  }

  if (socketPath === null) return { ok: false, message: "--socket is required" };
  if (stateDir === null) return { ok: false, message: "--state is required" };
  if (devicePath === null) return { ok: false, message: "--device is required" };
  return { ok: true, flags: { socketPath, stateDir, devicePath, testClock } };
}

// ---------------------------------------------------------------------------
// Startup (§4.1)
// ---------------------------------------------------------------------------

/**
 * The §4.1 startup order. Returns the exit code of a startup failure, and never
 * returns after a successful start (the daemon runs until SIGTERM/SIGINT).
 */
async function run(flags: DaemonFlags): Promise<number> {
  // Step 2: the state directory and the two loaded files.
  ensureStateDir(flags.stateDir);
  const configLoaded = loadConfig(flags.stateDir);
  const stateLoaded = loadStateFile(flags.stateDir);

  // Step 3: is another daemon alive on the path? A complete `status` line back
  // within 500 ms of real time means yes, which is a fatal startup error.
  if (existsSync(flags.socketPath)) {
    if (await probeExistingDaemon(flags.socketPath)) {
      process.stderr.write(
        `ballast: another daemon is already answering on ${flags.socketPath}\n`,
      );
      return 1;
    }
    removeFile(flags.socketPath);
  }

  // The wiring state, closed over by the emit hook, the poll loop and shutdown.
  let server: ClientServer | null = null;
  let socketCreated = false;
  let stopping = false;
  let shutdownTask: Promise<void> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last instant the real-time loop ran a poll or an attempt for. */
  let wallCursor = 0;

  const warnings = [...configLoaded.warnings, ...stateLoaded.warnings];
  const core = createCore({
    now: flags.testClock ?? Date.now(),
    testClock: flags.testClock !== null,
    socketPath: flags.socketPath,
    stateDir: flags.stateDir,
    devicePath: flags.devicePath,
    config: configLoaded.config,
    state: stateLoaded.state,
    warnings,
    // §11.5: one line stamped with the clock, plus the §12.4 push. The server is
    // still null while the startup warnings are emitted; nothing is subscribed
    // then, so the push is skipped.
    emit: (body: EventBody) => {
      const event: Event = { ...body, t: core.now };
      try {
        appendEvent(core.stateDir, event);
      } catch {
        // A failed append must never take the daemon down.
      }
      const active = server;
      if (active === null) return;
      try {
        active.pushEvent(event);
      } catch {
        // A subscriber write must never take the daemon down either.
      }
    },
  });

  // §11.1/§11.2: both files exist after startup. A corrupt file was moved aside
  // and its defaults are written; a missing one is created.
  if (configLoaded.missing || configLoaded.warnings.length > 0) {
    writeConfig(core.stateDir, core.config);
  }
  if (stateLoaded.missing || stateLoaded.warnings.length > 0) {
    writeState(core);
  }

  // §11.4: each corrupt file is also a `warning` event, before clients exist.
  for (const warning of warnings) {
    core.emit({ type: "warning", code: "corrupt-file", file: warning.file });
  }

  // §4.1: install the signal handlers early.
  function beginShutdown(): void {
    if (shutdownTask === null) {
      shutdownTask = shutdown().catch(() => {
        process.exit(0);
      });
    }
  }
  process.on("SIGTERM", beginShutdown);
  process.on("SIGINT", beginShutdown);

  // -------------------------------------------------------------------------
  // The clock (§3): the wall clock between polls, or the injected test clock.
  // -------------------------------------------------------------------------

  function syncClock(): void {
    if (!core.testClock) core.now = Date.now();
  }

  // -------------------------------------------------------------------------
  // One poll (§6) and one backoff attempt (§7.1)
  // -------------------------------------------------------------------------

  /**
   * The `ControlSender` every module gets (§8.2). A command the device
   * acknowledged changes the device's controls, so the known state is kept in
   * step: otherwise the follow-up pass of a mode change (§8.5), the pause pair
   * (§8.4) or any later pass in the same reading's lifetime would compare a
   * wanted control with the controls from before the previous pass and send
   * nothing. A failure is not recorded, so the next pass sends it again.
   */
  const controlSender: ControlSender = async (state, op, on) => {
    const sent = await sendControl(state, op, on);
    if (sent) noteControlSent(state, op, on);
    return sent;
  };

  /** §8.5: the guarded "policy pass at once" the other modules call. */
  const runPolicy: RunPolicy = async () => {
    if (canRunPolicy(core)) await policyPass(core, controlSender);
  };

  /** §6: read, rate update, policy pass, schedule check — event order included. */
  async function poll(instant: number): Promise<void> {
    core.now = instant;

    const result = await readDevice(core);
    noteReadAttempt(core, result);

    // §7: the third bad reading in a row opens `device-error`; this poll ends
    // there (no rate update, no policy pass, no schedule check).
    if (!result.ok && core.failures >= 3 && core.error === null) {
      enterDeviceError(core, result.reason);
      await sendFailSafe(core, controlSender);
      return;
    }

    if (result.ok) {
      // §9: the sample compares against the previous good reading, so the rate
      // update runs before `core.reading` is replaced.
      updateRate(core, result.reading);
      core.reading = result.reading;
    }

    // On a bad read the pass still runs on the earlier good reading (§6).
    await policyPass(core, controlSender);
    await scheduleCheck(core, runPolicy);
  }

  /** §7.1: one backoff attempt, in the SPEC's order. */
  async function attempt(instant: number): Promise<void> {
    core.now = instant;

    if (!(await ensureConnection(core))) {
      noteReadAttempt(core, { ok: false, reason: "connect" });
      noteAttemptFailed(core);
      return;
    }

    await sendFailSafe(core, controlSender);

    const result = await readDevice(core);
    noteReadAttempt(core, result);

    if (result.ok) {
      // §7.1 recovery: device-ok, failures = 0, leave the phase, policy pass.
      exitDeviceError(core);
      core.reading = result.reading;
      await policyPass(core, controlSender);
    } else {
      noteAttemptFailed(core);
    }
    // An attempt runs neither the rate update nor the schedule check (§7.1).
  }

  // -------------------------------------------------------------------------
  // Clock commands (§3.1, §3.2)
  // -------------------------------------------------------------------------

  /** §3.1: every due poll or backoff attempt in order, then one schedule check. */
  async function advanceClock(ms: number): Promise<void> {
    const end = core.now + ms;
    for (let at = nextDueInstant(core); at <= end; at = nextDueInstant(core)) {
      if (core.error !== null) await attempt(at);
      else await poll(at);
    }
    core.now = end;
    // §3.1: skipped while in `device-error` — no schedule work in that phase.
    if (core.error === null) await scheduleCheck(core, runPolicy);
  }

  /** §3.2: move at once, reconcile, one poll (or one attempt inside an error). */
  async function jumpClock(ms: number): Promise<void> {
    const from = core.now;
    core.now = from + ms;
    if (core.error === null) {
      await jumpReconcile(core, from, core.now, runPolicy);
      await poll(core.now);
    } else {
      await attempt(core.now);
      // §3.2/§7.1: the landing time is the new start of the backoff schedule.
      if (core.error !== null) resetBackoffAnchor(core, core.now);
    }
  }

  // -------------------------------------------------------------------------
  // Command results (§12.3)
  // -------------------------------------------------------------------------

  function statusResult(): StatusResult {
    const reading = core.reading;
    return {
      mode: core.mode,
      phase: core.phase,
      target: core.target,
      level: reading === null ? null : reading.level,
      plugged: reading === null ? null : reading.plugged,
      tempC: reading === null ? null : reading.tempC,
      next: nextTopup(core),
      warnings: core.warnings.map((warning) => ({ ...warning })),
      device: {
        ok: core.deviceOk,
        failures: core.failures,
        lastOkAt: core.lastOkAt,
      },
    };
  }

  function configValue(key: ConfigKey): unknown {
    if (key === "leave") return { ...core.config.leave };
    return core.config[key];
  }

  type SettableConfigKey = Exclude<ConfigKey, "leave">;

  function setConfigValue(key: SettableConfigKey, value: unknown): void {
    switch (key) {
      case "timezone":
        core.config.timezone = value as string;
        break;
      case "topupTarget":
        core.config.topupTarget = value as number;
        break;
      case "minLeadMin":
        core.config.minLeadMin = value as number;
        break;
      case "defaultRatePctPerMin":
        core.config.defaultRatePctPerMin = value as number;
        break;
      default:
        break;
    }
  }

  function scheduleView(): {
    timezone: string;
    leave: Record<string, string>;
    next: NextInfo | null;
  } {
    return {
      timezone: core.config.timezone,
      leave: { ...core.config.leave },
      next: nextTopup(core),
    };
  }

  function isValidTarget(value: unknown): value is number {
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 20 &&
      value <= 100
    );
  }

  function isValidClockMs(value: unknown): value is number {
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value > 0 &&
      value <= CLOCK_LIMIT_MS
    );
  }

  // -------------------------------------------------------------------------
  // The command map (§12.3)
  // -------------------------------------------------------------------------

  const commands: CommandMap = {
    hello: (request) => {
      const version = request.args.version;
      if (typeof version !== "number" || !Number.isInteger(version)) {
        return fail("E_BAD_ARGS", "version must be the integer 1", "version");
      }
      if (version !== 1) {
        return fail("E_VERSION", `unsupported protocol version ${version}`);
      }
      return ok({ version: 1, daemon: "ballast" });
    },

    status: () => {
      syncClock();
      return ok(statusResult());
    },

    mode: async (request) => {
      syncClock();
      const raw = request.args.mode;
      if (typeof raw !== "string") {
        return fail("E_BAD_ARGS", "mode must be a string", "mode");
      }
      if (raw === "topup") {
        return fail("E_STATE", "the top-up mode is set by the schedule only");
      }
      if (raw !== "hold" && raw !== "full" && raw !== "pause") {
        return fail("E_BAD_ARGS", `unknown mode ${JSON.stringify(raw)}`, "mode");
      }
      const mode: ClientMode = raw;
      if ("target" in request.args && mode !== "hold") {
        return fail("E_BAD_ARGS", "target is only valid with mode hold", "target");
      }
      const target = request.args.target;
      if (target !== undefined) {
        if (!isValidTarget(target)) {
          return fail(
            "E_BAD_ARGS",
            "target must be an integer between 20 and 100",
            "target",
          );
        }
      }
      await applyClientMode(core, mode, target, runPolicy);
      return ok({ mode: core.mode, target: core.target });
    },

    "config.get": (request) => {
      syncClock();
      const key = request.args.key;
      if (key === undefined) {
        return ok({
          timezone: core.config.timezone,
          leave: { ...core.config.leave },
          topupTarget: core.config.topupTarget,
          minLeadMin: core.config.minLeadMin,
          defaultRatePctPerMin: core.config.defaultRatePctPerMin,
        });
      }
      if (!isConfigKey(key)) {
        return fail("E_BAD_ARGS", "unknown config key", "key");
      }
      return ok({ key, value: configValue(key) });
    },

    "config.set": (request) => {
      syncClock();
      const rawKey = request.args.key;
      if (!isConfigKey(rawKey) || rawKey === "leave") {
        return fail(
          "E_BAD_ARGS",
          "key is not settable through config.set",
          "key",
        );
      }
      const key: SettableConfigKey = rawKey;
      const value = request.args.value;
      if (!validateConfigValue(key, value)) {
        return fail("E_BAD_ARGS", `invalid value for ${key}`, "value");
      }
      const changed = configValue(key) !== value;
      setConfigValue(key, value);
      writeConfig(core.stateDir, core.config);
      if (changed) core.emit({ type: "config", key, value: value as string | number | boolean | null });
      return ok({ key, value });
    },

    "schedule.get": () => {
      syncClock();
      return ok(scheduleView());
    },

    "schedule.set": (request) => {
      syncClock();
      const leave = request.args.leave;
      if (typeof leave !== "object" || leave === null || Array.isArray(leave)) {
        return fail("E_BAD_ARGS", "leave must be an object", "leave");
      }
      const entries = Object.entries(leave as Record<string, unknown>);

      // Validate everything first so a bad day cannot half-apply.
      for (const [day, value] of entries) {
        if (!isWeekday(day)) {
          return fail("E_BAD_ARGS", `${day} is not a weekday`, `leave.${day}`);
        }
        if (value !== null && !isHHMM(value)) {
          return fail(
            "E_BAD_ARGS",
            `${day} needs "HH:MM" or null`,
            `leave.${day}`,
          );
        }
      }

      const changes: Array<{ day: Weekday; value: string | null }> = [];
      for (const [day, value] of entries) {
        const weekday = day as Weekday;
        if (value === null) {
          if (core.config.leave[weekday] !== undefined) {
            delete core.config.leave[weekday];
            changes.push({ day: weekday, value: null });
          }
          continue;
        }
        const text = value as string;
        if (core.config.leave[weekday] !== text) {
          core.config.leave[weekday] = text;
          changes.push({ day: weekday, value: text });
        }
      }

      writeConfig(core.stateDir, core.config);
      for (const change of changes) {
        core.emit({ type: "config", key: `leave.${change.day}`, value: change.value });
      }
      return ok(scheduleView());
    },

    log: (request) => {
      const raw = request.args.n;
      const n = raw === undefined ? LOG_DEFAULT_COUNT : raw;
      if (
        typeof n !== "number" ||
        !Number.isInteger(n) ||
        n < 1 ||
        n > LOG_MAX_COUNT
      ) {
        return fail(
          "E_BAD_ARGS",
          `n must be an integer between 1 and ${LOG_MAX_COUNT}`,
          "n",
        );
      }
      return ok({ events: readLastEvents(core.stateDir, n) });
    },

    subscribe: (_request, context) => {
      context.subscribe();
      return ok({ subscribed: true });
    },

    "clock.advance": async (request) => {
      if (!core.testClock) {
        return fail("E_BAD_ARGS", "clock.advance needs --test-clock", "ms");
      }
      const ms = request.args.ms;
      if (!isValidClockMs(ms)) {
        return fail(
          "E_BAD_ARGS",
          `ms must be a positive integer up to ${CLOCK_LIMIT_MS}`,
          "ms",
        );
      }
      await advanceClock(ms);
      return ok({ now: core.now });
    },

    "clock.jump": async (request) => {
      if (!core.testClock) {
        return fail("E_BAD_ARGS", "clock.jump needs --test-clock", "ms");
      }
      const ms = request.args.ms;
      if (!isValidClockMs(ms)) {
        return fail(
          "E_BAD_ARGS",
          `ms must be a positive integer up to ${CLOCK_LIMIT_MS}`,
          "ms",
        );
      }
      await jumpClock(ms);
      return ok({ now: core.now });
    },
  };

  // -------------------------------------------------------------------------
  // Listen, first poll, then the loop
  // -------------------------------------------------------------------------

  server = await createServer({ socketPath: flags.socketPath, commands });
  socketCreated = true;

  // §4.1 step 4: the k = 0 poll, a normal poll.
  try {
    await poll(core.start);
  } catch (error) {
    process.stderr.write(`ballast: the first poll failed: ${describeError(error)}\n`);
  }

  // Without --test-clock, keep polling every 2000 ms of real time (§3).
  wallCursor = core.start;
  scheduleNextPoll();

  // -------------------------------------------------------------------------
  // The real-time poll loop (§3, without --test-clock)
  // -------------------------------------------------------------------------

  function scheduleNextPoll(): void {
    if (core.testClock || stopping || pollTimer !== null) return;
    // The instants come from the fixed grid, not from `core.now`: a command can
    // move `core.now` to the wall clock between two ticks, and the grid must not
    // move with it.
    const due = wallDueInstant();
    const delay = Math.max(0, due - Date.now());
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void serialize(async () => {
        if (stopping) return;
        try {
          await wallTick(due);
        } catch (error) {
          // One bad tick must never stop the loop (§3); keep polling.
          process.stderr.write(
            `ballast: the real-time poll failed: ${describeError(error)}\n`,
          );
          core.now = Date.now();
          scheduleNextPoll();
        }
      }).catch(() => {});
    }, delay);
  }

  /** The next instant with work on the wall clock: the grid, or a backoff attempt. */
  function wallDueInstant(): number {
    return core.error === null ? nextGridInstant(core, wallCursor) : core.error.nextAttemptAt;
  }

  /** Catches up with the wall clock, one due poll or attempt at a time. */
  async function wallTick(firstDue: number): Promise<void> {
    if (stopping || core.testClock) return;
    const end = Date.now();

    // A busy event loop can leave several poll instants due at once; the cap
    // keeps a clock that jumped wildly from spinning forever.
    let at = firstDue;
    let guard = 0;
    while (at <= end && guard < 10000) {
      if (core.error !== null) await attempt(at);
      else await poll(at);
      wallCursor = at;
      if (stopping) return;
      guard += 1;
      at = wallDueInstant();
    }

    core.now = Date.now();
    scheduleNextPoll();
  }

  // -------------------------------------------------------------------------
  // Shutdown (§4.1)
  // -------------------------------------------------------------------------

  async function shutdown(): Promise<void> {
    stopping = true;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }

    // §4.1: hand the controls back, charge first then adapter, best effort,
    // whatever the last reading or phase was. Serialised so it cannot overlap a
    // poll that is still running.
    await serialize(async () => {
      try {
        await controlSender(core, "charge", true);
      } catch {
        // best effort
      }
      try {
        await controlSender(core, "adapter", true);
      } catch {
        // best effort
      }
    }).catch(() => {});

    closeDevice(core);

    const active = server;
    server = null;
    if (active !== null) {
      try {
        await active.close();
      } catch {
        // A listener that is already gone is fine.
      }
    }

    // §4.1: only the socket file this daemon created.
    if (socketCreated) {
      socketCreated = false;
      removeFile(flags.socketPath);
    }

    process.exit(0);
  }

  // The listener keeps the process alive; shutdown exits with code 0.
  await new Promise<void>(() => {});
  return 0;
}

// ---------------------------------------------------------------------------
// Startup probe (§4.1 step 3)
// ---------------------------------------------------------------------------

/**
 * True when something on `socketPath` answers the §4.1 probe line with a
 * complete line within 500 ms of real time. Any connect failure (a stale file)
 * or silence is `false`.
 */
function probeExistingDaemon(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let socket: net.Socket;
    try {
      socket = net.connect(socketPath);
    } catch {
      resolve(false);
      return;
    }

    let settled = false;
    let buffer = "";
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), SOCKET_PROBE_TIMEOUT_MS);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, cmd: "status" })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.includes("\n")) finish(true);
    });
    // A late socket error must never escape as an uncaught event.
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or not ours to remove; the later listen reports a real
    // problem with its own error.
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

process.exitCode = await main(process.argv.slice(2));
