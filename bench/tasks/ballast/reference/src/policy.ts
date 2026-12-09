/**
 * Modes, phases and the policy (§8), mode changes (§8.5) and the device-error
 * fail-safe (§7).
 *
 * The top-up start and end events of §10.5 are the mode machinery of §8.5, so
 * they live here too; schedule.ts decides *when* they happen.
 */

import type {
  BadReason,
  BandAction,
  ClientMode,
  ControlSender,
  Core,
  Mode,
  Phase,
  RunPolicy,
} from "./types.js";
import { BACKOFF_MS, backoffDelayAfter, setPhase } from "./core.js";
import { writeState } from "./persist.js";

/** §7.1: the delay from entering `device-error` to the first attempt. */
const FIRST_ATTEMPT_DELAY_MS = BACKOFF_MS[0];

/** §8.3 step 5: heat on at 40.0 °C, off at 37.0 °C. */
const HEAT_ON_C = 40.0;
const HEAT_OFF_C = 37.0;

/** The control pair a phase wants (§8.2). */
type Wanted = { charge: boolean; adapter: boolean };

// ---------------------------------------------------------------------------
// Sending commands (§8.2)
// ---------------------------------------------------------------------------

/**
 * Sends only the controls that differ from the latest good reading, charge
 * first then adapter, each awaiting its reply. Never compares with what was
 * just sent: a failed command is retried by a later pass.
 */
async function sendWanted(
  core: Core,
  send: ControlSender,
  wanted: Wanted,
): Promise<void> {
  const reading = core.reading;
  if (reading === null) return;
  if (wanted.charge !== reading.charging) await send(core, "charge", wanted.charge);
  if (wanted.adapter !== reading.adapter) {
    await send(core, "adapter", wanted.adapter);
  }
}

// ---------------------------------------------------------------------------
// Bands (§8.6)
// ---------------------------------------------------------------------------

/** The §8.6 band table for `hold`: the two sticky rows, then the fresh ones. */
function holdAction(band: BandAction, level: number, target: number): BandAction {
  if (band === "sail" && level > target) return "sail";
  if (band === "charge" && level < target) return "charge";
  if (level > target + 2) return "sail";
  if (level <= target - 5) return "charge";
  return "hold";
}

/** The §8.6 band table for `topup`: the same table without the sail rows. */
function topupAction(band: BandAction, level: number, target: number): BandAction {
  if (band === "charge" && level < target) return "charge";
  if (level <= target - 5) return "charge";
  return "hold";
}

function actionPhase(action: BandAction): Phase {
  if (action === "sail") return "sailing";
  if (action === "charge") return "charging";
  return "holding";
}

function actionWanted(action: BandAction): Wanted {
  if (action === "sail") return { charge: false, adapter: false };
  if (action === "charge") return { charge: true, adapter: true };
  return { charge: false, adapter: true };
}

/** Runs one band evaluation: remembers the action, sets the phase, sends. */
async function runBand(
  core: Core,
  send: ControlSender,
  action: BandAction,
): Promise<void> {
  core.band = action;
  setPhase(core, actionPhase(action));
  await sendWanted(core, send, actionWanted(action));
}

// ---------------------------------------------------------------------------
// Mode changes (§8.5)
// ---------------------------------------------------------------------------

/**
 * Changes the mode outside a client command (the unplug rules): clears the §8.7
 * flag when the mode leaves `full`, writes `state.json` and logs `mode`.
 */
function changeMode(core: Core, mode: Mode): void {
  const prev = core.mode;
  if (prev === mode) return;
  core.mode = mode;
  if (prev === "full") core.reached100 = false;
  writeState(core);
  core.emit({ type: "mode", mode, prev });
}

// ---------------------------------------------------------------------------
// The policy pass (§8.3)
// ---------------------------------------------------------------------------

export async function policyPass(
  core: Core,
  send: ControlSender,
): Promise<void> {
  // `device-error` outranks everything: no policy pass runs in that phase (§8.3).
  if (core.error !== null) return;

  const reading = core.reading;

  // 1. No good reading yet: nothing is known, nothing is sent.
  if (reading === null) {
    setPhase(core, "starting");
    return;
  }

  const level = reading.level;

  // 2. A full charge or a top-up ends on unplug.
  if (!reading.plugged) {
    if (core.mode === "full" && core.reached100) {
      changeMode(core, core.prevMode);
    } else if (
      core.mode === "topup" &&
      core.topup !== null &&
      level >= core.config.topupTarget
    ) {
      // §10.5: the pass continues with the restored mode (§8.5).
      await finishTopup(core, "unplug", async () => {});
    }
  }

  // 3. Pause hands off: the pair is sent once, when the phase was not paused.
  if (core.mode === "pause") {
    const wasPaused = core.phase === "paused";
    setPhase(core, "paused");
    if (!wasPaused) await sendWanted(core, send, { charge: true, adapter: true });
    return;
  }

  // 4. Not plugged: the platform owns the battery now.
  if (!reading.plugged) {
    setPhase(core, "on-battery");
    return;
  }

  // 5. Heat guard, with the 40/37 hysteresis; band memory is left untouched.
  if (reading.tempC >= HEAT_ON_C) core.heated = true;
  else if (reading.tempC <= HEAT_OFF_C) core.heated = false;
  if (core.heated) {
    setPhase(core, "heat-hold");
    await sendWanted(core, send, { charge: false, adapter: true });
    return;
  }

  // 7. Full: charge to 100, then hold there (§8.7).
  if (core.mode === "full") {
    if (level >= 100) {
      core.reached100 = true;
      setPhase(core, "holding");
      await sendWanted(core, send, { charge: false, adapter: true });
    } else {
      setPhase(core, "charging");
      await sendWanted(core, send, { charge: true, adapter: true });
    }
    return;
  }

  // 8. Top-up: the band table without the sail branches (§10.5 tracking).
  if (core.mode === "topup") {
    if (core.topup !== null && level >= core.config.topupTarget) {
      core.topup.reachedTarget = true;
    }
    await runBand(
      core,
      send,
      topupAction(core.band, level, core.config.topupTarget),
    );
    return;
  }

  // 6. Hold: the band action around `target`.
  await runBand(core, send, holdAction(core.band, level, core.target));
}

// ---------------------------------------------------------------------------
// Client mode commands (§8.5, §12.3)
// ---------------------------------------------------------------------------

export async function applyClientMode(
  core: Core,
  mode: ClientMode,
  target: number | undefined,
  runPolicy: RunPolicy,
): Promise<void> {
  const runningTopup = core.mode === "topup";
  const targetChanged =
    mode === "hold" && target !== undefined && target !== core.target;
  const modeChanged = runningTopup || core.mode !== mode;
  // Same mode and same target: nothing at all happens (§8.5).
  if (!modeChanged && !targetChanged) return;

  const prev = core.mode;
  const base = runningTopup ? core.prevMode : core.mode;
  if (runningTopup) cancelTopup(core); // logs `topup-end`, reason `cancelled`
  if (mode === "full" && base !== "full") core.prevMode = base;
  core.mode = mode;
  if (mode === "hold" && target !== undefined) core.target = target;
  if (prev === "full" && mode !== "full") core.reached100 = false;
  writeState(core);
  if (prev !== mode) core.emit({ type: "mode", mode, prev });
  await runPolicy();
}

// ---------------------------------------------------------------------------
// Top-up start and end (§10.5)
// ---------------------------------------------------------------------------

export async function beginTopup(
  core: Core,
  leaveAt: number,
  startAt: number,
  runPolicy: RunPolicy,
): Promise<void> {
  const prev = core.mode;
  core.prevMode = prev;
  core.mode = "topup";
  if (prev === "full") core.reached100 = false;
  core.topup = { leaveAt, startAt, reachedTarget: false };
  core.handled.add(leaveAt);
  core.emit({ type: "topup-start", leaveAt, startAt });
  if (prev !== "topup") core.emit({ type: "mode", mode: "topup", prev });
  writeState(core);
  await runPolicy();
}

export async function finishTopup(
  core: Core,
  reason: "leave" | "unplug",
  runPolicy: RunPolicy,
): Promise<void> {
  const topup = core.topup;
  if (topup === null) return;
  core.emit({ type: "topup-end", leaveAt: topup.leaveAt, reason });
  core.lastSchedule = { leaveAt: topup.leaveAt, result: "done" };
  core.topup = null;
  writeState(core);
  const prev = core.mode;
  const restored = core.prevMode;
  if (prev !== restored) {
    core.mode = restored;
    if (prev === "full") core.reached100 = false;
    // §11.2: every mode change is on disk at once, so state.json shows the
    // restored mode as soon as `topup-end` is logged.
    writeState(core);
    core.emit({ type: "mode", mode: core.mode, prev });
  }
  await runPolicy();
}

export function cancelTopup(core: Core): void {
  const topup = core.topup;
  if (topup === null) return;
  core.emit({ type: "topup-end", leaveAt: topup.leaveAt, reason: "cancelled" });
  core.lastSchedule = { leaveAt: topup.leaveAt, result: "cancelled" };
  core.topup = null;
  writeState(core);
}

// ---------------------------------------------------------------------------
// Device error and backoff (§7, §7.1)
// ---------------------------------------------------------------------------

export function enterDeviceError(core: Core, reason: BadReason): void {
  core.emit({ type: "device-error", reason });
  setPhase(core, "device-error");
  core.error = {
    anchorAt: core.now,
    attempt: 0,
    nextAttemptAt: core.now + FIRST_ATTEMPT_DELAY_MS,
    pendingCharge: true,
    pendingAdapter: true,
  };
}

export async function sendFailSafe(
  core: Core,
  send: ControlSender,
): Promise<void> {
  const error = core.error;
  if (error === null) return;
  if (error.pendingCharge) {
    if (await send(core, "charge", true)) error.pendingCharge = false;
  }
  if (error.pendingAdapter) {
    if (await send(core, "adapter", true)) error.pendingAdapter = false;
  }
}

export function noteAttemptFailed(core: Core): void {
  const error = core.error;
  if (error === null) return;
  error.attempt += 1;
  error.nextAttemptAt = core.now + backoffDelayAfter(error.attempt);
}

export function resetBackoffAnchor(core: Core, at: number): void {
  const error = core.error;
  if (error === null) return;
  error.anchorAt = at;
  error.attempt = 0;
  error.nextAttemptAt = at + FIRST_ATTEMPT_DELAY_MS;
}

export function exitDeviceError(core: Core): void {
  if (core.error === null) return;
  core.emit({ type: "device-ok" });
  core.error = null;
}
