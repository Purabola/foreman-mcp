/**
 * Modes, phases and the policy (§8), mode changes (§8.5) and the device-error
 * fail-safe (§7).
 *
 * The top-up start and end events of §10.5 are the mode machinery of §8.5, so
 * they live here too; schedule.ts decides *when* they happen.
 */

import type {
  BadReason,
  ClientMode,
  ControlSender,
  Core,
  RunPolicy,
} from "./types.js";

/**
 * One policy pass (§8.3), checks in table order: 1 no good reading, 2 full or
 * top-up ends on unplug, 3 pause, 4 not plugged, 5 heat guard, 6 hold band,
 * 7 full, 8 top-up band. Sets the phase through `setPhase` (core.ts), sends a
 * control command through `send` only when it would change the device state
 * (§8.2, charge first then adapter), and keeps `core.band` (§8.6),
 * `core.heated` (§8.3), `core.reached100` (§8.7, cleared when the mode leaves
 * `full`) and `core.topup.reachedTarget` (§10.5 level tracking). Writes
 * `state.json` when the mode changed. A top-up ended here (§8.3 step 2) calls
 * `finishTopup` with a no-op `runPolicy`: the pass continues with the new mode.
 */
export async function policyPass(
  core: Core,
  send: ControlSender,
): Promise<void> {
  throw new Error("not implemented");
}

/**
 * A client `mode` command (§8.5, §12.3), excluding argument validation: a
 * running top-up is cancelled first (`cancelTopup`: the mode goes back to its
 * `prevMode`, that is the base); `prevMode` becomes the base when the requested
 * mode is `full` and the base is not `full`; the mode becomes the requested one
 * and `target` is applied for `hold` only; `state.json` is written. When the
 * mode changed, logs `topup-end` (if a top-up was cancelled) then `mode` and
 * runs `runPolicy`: a mode change takes effect at once (§8.5). A command for the
 * mode already in force changes nothing, logs nothing and runs no pass.
 */
export async function applyClientMode(
  core: Core,
  mode: ClientMode,
  target: number | undefined,
  runPolicy: RunPolicy,
): Promise<void> {
  throw new Error("not implemented");
}

/**
 * §10.5 start, called by the schedule: marks the leave handled, `prevMode` = the
 * mode in force, mode = `topup`, `core.topup` = `{leaveAt, startAt,
 * reachedTarget: false}`, logs `topup-start` then `mode` when the mode changed,
 * writes `state.json`, then runs `runPolicy`.
 */
export async function beginTopup(
  core: Core,
  leaveAt: number,
  startAt: number,
  runPolicy: RunPolicy,
): Promise<void> {
  throw new Error("not implemented");
}

/**
 * §10.5 end with reason `leave` or `unplug`: logs `topup-end {leaveAt, reason}`,
 * sets `lastSchedule` (`done`), clears `core.topup`, writes `state.json`, then
 * restores `prevMode` and logs `mode` when it changed, then runs `runPolicy`.
 * The §8.3 step 2 unplug rule runs inside a policy pass and passes a no-op
 * `runPolicy`: the pass continues with the new mode (§8.5).
 */
export async function finishTopup(
  core: Core,
  reason: "leave" | "unplug",
  runPolicy: RunPolicy,
): Promise<void> {
  throw new Error("not implemented");
}

/**
 * §10.5 end with reason `cancelled`, called by a client `mode` command (§8.5):
 * logs `topup-end {leaveAt, reason: "cancelled"}`, sets `lastSchedule`
 * (`cancelled`), clears `core.topup` and writes `state.json`. It leaves the mode
 * alone, so the caller produces a single `mode` event.
 */
export function cancelTopup(core: Core): void {
  throw new Error("not implemented");
}

/**
 * §7: the third bad reading in a row. Logs `device-error {reason}`, sets phase
 * `device-error`, opens `core.error` with `anchorAt = core.now`, attempt 0, the
 * first backoff attempt at `now + 2000` and both fail-safe commands pending. The
 * caller then calls `sendFailSafe` and ends the poll.
 */
export function enterDeviceError(core: Core, reason: BadReason): void {
  throw new Error("not implemented");
}

/**
 * §7, §7.1 step 2: sends the pending fail-safe `charge on` and then `adapter on`
 * through `send`, without the §8.2 change rule; a command whose reply is not ok
 * stays pending for the next attempt.
 */
export async function sendFailSafe(
  core: Core,
  send: ControlSender,
): Promise<void> {
  throw new Error("not implemented");
}

/**
 * §7.1: the attempt at `core.now` failed. Counts it (attempt + 1) and moves
 * `nextAttemptAt` to `now + backoffDelayAfter(attempt)` (core.ts).
 */
export function noteAttemptFailed(core: Core): void {
  throw new Error("not implemented");
}

/**
 * §3.2, §7.1: a `clock.jump` that lands in `device-error` restarts the backoff
 * schedule from the landing time `at`, exactly as if the error had been entered
 * there. Sets `core.error.anchorAt` and `nextAttemptAt` to `at`/`at + 2000` and
 * `attempt` to 0; the pending fail-safe commands stay pending. Does nothing when
 * not in `device-error`.
 */
export function resetBackoffAnchor(core: Core, at: number): void {
  throw new Error("not implemented");
}

/**
 * §7.1: a good reply during an attempt. Logs `device-ok` and clears `core.error`,
 * so the daemon leaves `device-error`; the policy pass that follows sets the
 * phase.
 */
export function exitDeviceError(core: Core): void {
  throw new Error("not implemented");
}
