/**
 * Charge-rate estimate (§9): an EWMA of percent per minute, sampled while the
 * phase is `charging` and the level rises.
 *
 * The mark itself is kept in step with the phase by `setPhase` (core.ts).
 */

import type { Core, Reading } from "./types.js";

import { writeState } from "./persist.js";

/** §9: samples are folded in with this weight on the newest one. */
const ALPHA = 0.2;

/** §9: `ewma` is used only from the third update on. */
const UPDATES_BEFORE_USE = 3;

/**
 * §9 poll step, run before the policy pass: when the phase of the previous pass
 * is `charging`, the device is plugged and `level` is higher than in the latest
 * good reading (`core.reading`, still the previous poll's at this point), take
 * one sample `(level - markLevel) / ((now - markTime) / 60000)`, fold it in with
 * `ewma = updates == 0 ? sample : 0.2 * sample + 0.8 * ewma`, raise `updates`
 * and move the mark to `(now, level)`. Writes `state.json` when it sampled.
 */
export function updateRate(core: Core, reading: Reading): void {
  if (core.phase !== "charging") return;
  if (!reading.plugged) return;
  const { markTime, markLevel } = core.rate;
  if (markTime === null || markLevel === null) return;
  const previous = core.reading;
  if (previous === null || reading.level <= previous.level) return;
  const minutes = (core.now - markTime) / 60000;
  // A sample needs elapsed clock time; a zero or negative span is not a rate.
  if (!(minutes > 0)) return;
  const sample = (reading.level - markLevel) / minutes;
  core.rate.ewma =
    core.rate.updates === 0
      ? sample
      : ALPHA * sample + (1 - ALPHA) * (core.rate.ewma ?? 0);
  core.rate.updates += 1;
  core.rate.markTime = core.now;
  core.rate.markLevel = reading.level;
  writeState(core);
}

/**
 * §9, §10.2: the rate the schedule uses: `ewma` once `updates >= 3`, else
 * `config.defaultRatePctPerMin`.
 */
export function ratePctPerMin(core: Core): number {
  if (core.rate.updates >= UPDATES_BEFORE_USE && core.rate.ewma !== null) {
    return core.rate.ewma;
  }
  return core.config.defaultRatePctPerMin;
}
