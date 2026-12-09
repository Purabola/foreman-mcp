/**
 * The weekly top-up schedule (§10): leave instants in an IANA zone (Intl only),
 * the lead, the schedule check, jump reconciliation and the top-up start and end
 * decisions. The mode machinery of §8.5 it triggers lives in policy.ts.
 */

import type { Core, LocalDate, NextInfo, RunPolicy } from "./types.js";

/**
 * §10.2: the leave instant of local date `date` and wall time `"HH:MM"` in
 * `timezone` — the earliest clock instant whose local wall-clock reading in the
 * zone is on that date and at or after `hhmm`. Gives the normal, spring-forward
 * (first valid minute after) and fall-back (first occurrence) cases from the one
 * rule. Epoch ms.
 */
export function leaveInstant(
  timezone: string,
  date: LocalDate,
  hhmm: string,
): number {
  throw new Error("not implemented");
}

/**
 * §10.2: `leadMin = level >= topupTarget ? minLeadMin : max(minLeadMin,
 * ceil((topupTarget - level) / rate))`, with `rate` from `ratePctPerMin`
 * (rate.ts). Whole minutes.
 */
export function leadMinutes(core: Core, level: number): number {
  throw new Error("not implemented");
}

/**
 * §10.2 as `status.next` and `schedule.get.next` report it: the earliest
 * configured leave instant strictly after `core.now` with
 * `startAt = leaveAt - leadMinutes * 60000` and `target = topupTarget`. `null`
 * when `leave` is empty or there is no good reading yet.
 */
export function nextTopup(core: Core): NextInfo | null {
  throw new Error("not implemented");
}

/**
 * §10.3, at the end of every poll and of every `clock.advance`. Does nothing
 * without a good reading and nothing at all while the daemon is in
 * `device-error` (§7.1: no schedule work in that phase; the daemon also skips
 * this call then). Ends a running top-up at or after its leave instant
 * (`finishTopup(core, "leave", runPolicy)`). Otherwise, for the next leave L
 * whose instant is not in `core.handled` and with `now` in `[startAt, leaveAt)`:
 * mark it handled, then `beginTopup` when plugged, else log `skipped {leaveAt}`
 * and set `lastSchedule = {leaveAt, result: "skipped"}` (writing `state.json`).
 * A `startAt` in the past is the "start at once" case (§10.3), including a start
 * that was missed during `device-error`.
 */
export async function scheduleCheck(
  core: Core,
  runPolicy: RunPolicy,
): Promise<void> {
  throw new Error("not implemented");
}

/**
 * §10.4, after `clock.jump` with `from` the clock before and `to` the clock
 * after: nothing without a good reading, while a top-up runs, or while the
 * daemon is in `device-error` (§3.2: a jump does no schedule work in that
 * phase). Over the leave instants of the local dates from 8 days before `from`
 * to 8 days after `to`, compute `startAt` with the current level and rate and
 * keep those with `from < startAt <= to`; take the largest `startAt`. Mark its
 * leave handled; if `to < leaveAt` start the top-up now when plugged, otherwise
 * log `skipped` (and `lastSchedule`); if the leave passed too, log
 * `missed {leaveAt}` and set `lastSchedule = {leaveAt, result: "missed"}`. Other
 * leave instants in the window log nothing.
 */
export async function jumpReconcile(
  core: Core,
  from: number,
  to: number,
  runPolicy: RunPolicy,
): Promise<void> {
  throw new Error("not implemented");
}
