/**
 * Charge-rate estimate (§9): an EWMA of percent per minute, sampled while the
 * phase is `charging` and the level rises.
 *
 * The mark itself is kept in step with the phase by `setPhase` (core.ts).
 */

import type { Core, Reading } from "./types.js";

/**
 * §9 poll step, run before the policy pass: when the phase of the previous pass
 * is `charging`, the device is plugged and `level` is higher than in the latest
 * good reading (`core.reading`, still the previous poll's at this point), take
 * one sample `(level - markLevel) / ((now - markTime) / 60000)`, fold it in with
 * `ewma = updates == 0 ? sample : 0.2 * sample + 0.8 * ewma`, raise `updates`
 * and move the mark to `(now, level)`. Writes `state.json` when it sampled.
 */
export function updateRate(core: Core, reading: Reading): void {
  throw new Error("not implemented");
}

/**
 * §9, §10.2: the rate the schedule uses: `ewma` once `updates >= 3`, else
 * `config.defaultRatePctPerMin`.
 */
export function ratePctPerMin(core: Core): number {
  throw new Error("not implemented");
}
