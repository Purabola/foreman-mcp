/**
 * The daemon's single mutable state object, plus the clock helpers every module
 * uses. §3 (clock), §6.4 (failure counter), §7.1 (backoff table).
 *
 * This module holds the `Core` instance and trivial state transitions only; the
 * behaviour lives in policy.ts, schedule.ts, device.ts, rate.ts, persist.ts and
 * the wiring in daemon.ts.
 */

import type {
  Config,
  ControlOp,
  Core,
  EventBody,
  Phase,
  ReadResult,
  StateFile,
  Warning,
} from "./types.js";

/** §3: the poll grid is fixed at `start + 2000k`. */
export const POLL_INTERVAL_MS = 2000;

/**
 * §7.1 backoff table. `BACKOFF_MS[0]` is the delay from entering `device-error`
 * to attempt 1; `BACKOFF_MS[n]` is the delay from failed attempt `n` to the next.
 */
export const BACKOFF_MS: readonly number[] = [
  2000, 4000, 8000, 16000, 32000, 60000,
];

/** Everything the daemon knows before the core exists. */
export type CoreInit = {
  /** Clock value at startup. */
  now: number;
  testClock: boolean;
  socketPath: string;
  stateDir: string;
  devicePath: string;
  config: Config;
  /** The validated contents of `state.json`, with `mode: "topup"` already folded into `prevMode`. */
  state: StateFile;
  warnings: Warning[];
  /** Installed by the daemon: writes one `events.jsonl` line and pushes it. */
  emit?: (body: EventBody) => void;
};

/**
 * Builds the state the daemon starts with: persisted fields from `state`, every
 * runtime field at its startup value (§8.2 phase `starting`, §8.6 band `none`,
 * §8.3 heated false, no reading, no failures), and `handled` seeded with
 * `lastSchedule.leaveAt` (§10.3).
 */
export function createCore(init: CoreInit): Core {
  const state = init.state;
  return {
    socketPath: init.socketPath,
    stateDir: init.stateDir,
    devicePath: init.devicePath,

    now: init.now,
    start: init.now,
    testClock: init.testClock,

    config: {
      ...init.config,
      leave: { ...init.config.leave },
    },

    mode: state.mode,
    prevMode: state.prevMode,
    target: state.target,
    lastSchedule: state.lastSchedule,

    phase: "starting",
    band: "none",
    heated: false,
    reached100: false,
    topup: null,

    rate: {
      ewma: state.rate.ewma,
      updates: state.rate.updates,
      markTime: null,
      markLevel: null,
    },

    reading: null,
    lastSeq: null,
    seqSince: null,
    failures: 0,
    deviceOk: false,
    lastOkAt: null,

    error: null,

    handled: new Set<number>(
      state.lastSchedule === null ? [] : [state.lastSchedule.leaveAt],
    ),

    warnings: [...init.warnings],

    emit: init.emit ?? (() => {}),
  };
}

// ---------------------------------------------------------------------------
// Simple getters
// ---------------------------------------------------------------------------

/** `level` of the latest good reading (§5), or null before the first one. */
export function latestLevel(core: Core): number | null {
  return core.reading === null ? null : core.reading.level;
}

/** True once a good reading has been seen. */
export function hasReading(core: Core): boolean {
  return core.reading !== null;
}

/** True while the daemon is in `device-error` (§7). */
export function inDeviceError(core: Core): boolean {
  return core.error !== null;
}

/**
 * §8.5: a mode change outside a policy pass runs a policy pass right after it,
 * "except while the daemon is in `device-error` or has no good reading yet".
 */
export function canRunPolicy(core: Core): boolean {
  return core.reading !== null && core.error === null;
}

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

/**
 * Sets `core.phase`. Emits `phase {phase, prev}` when it changes (§8.2) and
 * keeps the §9 rate mark in step: entering `charging` sets the mark to
 * `(core.now, latest level)`, leaving `charging` clears it. Does nothing else.
 */
export function setPhase(core: Core, phase: Phase): void {
  const prev = core.phase;
  if (prev === phase) return;
  core.phase = phase;
  if (phase === "charging") {
    core.rate.markTime = core.now;
    core.rate.markLevel = latestLevel(core);
  } else if (prev === "charging") {
    core.rate.markTime = null;
    core.rate.markLevel = null;
  }
  core.emit({ type: "phase", phase, prev });
}

/**
 * Records the outcome of one device read attempt (§6.4, §7.1): a good result
 * zeroes `failures` and sets `lastOkAt = core.now`; a bad one raises `failures`.
 * It does not touch `core.reading` (the caller adopts a good reading after the
 * rate update) and does not change phase or the error state.
 */
export function noteReadAttempt(core: Core, result: ReadResult): void {
  if (result.ok) {
    core.failures = 0;
    core.deviceOk = true;
    core.lastOkAt = core.now;
  } else {
    core.failures += 1;
    core.deviceOk = false;
  }
}

/**
 * Records a control command the device acknowledged (§8.2): the latest good
 * reading's `charging` / `adapter` now describe the device's real state, so the
 * next policy pass compares what a phase wants against what the device has —
 * even when no new reading has arrived in between.
 *
 * §8.2 compares a wanted control with "charging and adapter of the latest good
 * reading". A pass that sends commands makes that reading out of date the moment
 * the device accepts them; without this the follow-up pass of a mode change (a
 * client `mode`, a top-up start or end, a target-only `mode hold`) — or the pause
 * pair of §8.4 — would compare against the controls from before the previous
 * pass and send nothing. A command that fails is not recorded, so the next pass
 * that wants it sends it again.
 *
 * Only these two fields are touched; the next good read overwrites them with
 * what the device reports.
 */
export function noteControlSent(core: Core, op: ControlOp, on: boolean): void {
  const reading = core.reading;
  if (reading === null) return;
  if (op === "charge") reading.charging = on;
  else reading.adapter = on;
}

// ---------------------------------------------------------------------------
// Clock helpers (§3, §7.1)
// ---------------------------------------------------------------------------

/** §7.1: delay in ms from the failed attempt number `attempt` (1-based) to the next one. */
export function backoffDelayAfter(attempt: number): number {
  if (attempt < 1) return BACKOFF_MS[0] as number;
  return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] as number;
}

/** §3: the first poll instant of the fixed grid strictly after `after`. */
export function nextGridInstant(core: Core, after: number): number {
  const k = Math.floor((after - core.start) / POLL_INTERVAL_MS) + 1;
  return core.start + k * POLL_INTERVAL_MS;
}

/** §3: every poll instant `t` with `from < t <= to`, in increasing order. */
export function gridInstantsBetween(
  core: Core,
  from: number,
  to: number,
): number[] {
  const out: number[] = [];
  for (let t = nextGridInstant(core, from); t <= to; t += POLL_INTERVAL_MS) {
    out.push(t);
  }
  return out;
}

/**
 * The next instant at which the daemon has work to do, strictly after
 * `core.now`: the backoff attempt while in `device-error` (§7.1, these replace
 * the poll instants), else the next poll instant of the grid (§3).
 */
export function nextDueInstant(core: Core): number {
  return core.error === null
    ? nextGridInstant(core, core.now)
    : core.error.nextAttemptAt;
}
