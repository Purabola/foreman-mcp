/**
 * The weekly top-up schedule (§10): leave instants in an IANA zone (Intl only),
 * the lead, the schedule check, jump reconciliation and the top-up start and end
 * decisions. The mode machinery of §8.5 it triggers lives in policy.ts.
 */

import type { Core, LocalDate, NextInfo, RunPolicy, Weekday } from "./types.js";
import { beginTopup, finishTopup } from "./policy.js";
import { ratePctPerMin } from "./rate.js";
import { writeState } from "./persist.js";

/**
 * Test seam: the cross-module calls schedule.ts makes. The defaults are the real
 * imports; the unit tests swap entries while policy.ts and rate.ts are still
 * stubs and restore them afterwards. Production code never touches it.
 */
export const scheduleDeps: {
  beginTopup: typeof beginTopup;
  finishTopup: typeof finishTopup;
  ratePctPerMin: typeof ratePctPerMin;
} = { beginTopup, finishTopup, ratePctPerMin };

const DAY_MS = 86400000;
const MINUTE_MS = 60000;

/** §10.1 weekdays in the local-date order of `getUTCDay()`, plus the loop order. */
const WEEKDAY_BY_INDEX: readonly Weekday[] = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
];

const MAX_SCAN_MINUTES = 3 * 1440;

// ---------------------------------------------------------------------------
// Local wall clock in an IANA zone (Intl only)
// ---------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One cached formatter per zone; throws for a zone `Intl` does not accept. */
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

type WallClock = LocalDate & { hour: number; minute: number; second: number };

/** The local wall-clock reading of `instant` in `timezone`. */
function wallClockAt(timezone: string, instant: number): WallClock {
  const parts = formatterFor(timezone).formatToParts(instant);
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      default:
        break;
    }
  }
  return { year, month, day, hour, minute, second };
}

/**
 * The local wall-clock reading as epoch ms, as if it were UTC. Comparing two of
 * these compares wall-clock readings; the difference is the zone's UTC offset
 * (wall − instant).
 */
function wallMsAt(timezone: string, instant: number): number {
  const wall = wallClockAt(timezone, instant);
  return Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
}

/** The local calendar date of `instant` in `timezone`. */
function localDateAt(timezone: string, instant: number): LocalDate {
  const wall = wallClockAt(timezone, instant);
  return { year: wall.year, month: wall.month, day: wall.day };
}

/** The local calendar date `days` calendar days after `date`. */
function addDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(
    Date.UTC(date.year, date.month - 1, date.day) + days * DAY_MS,
  );
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** The weekday key (§10.1) of a local calendar date. */
function weekdayOf(date: LocalDate): Weekday {
  const index = new Date(
    Date.UTC(date.year, date.month - 1, date.day),
  ).getUTCDay();
  return WEEKDAY_BY_INDEX[index] as Weekday;
}

/** Parses a validated `"HH:MM"` into minutes after local midnight. */
function wallMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(":");
  return Number(hours) * 60 + Number(minutes);
}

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
  // The wanted reading, as a wall-clock value in ms.
  const target =
    Date.UTC(date.year, date.month - 1, date.day) + wallMinutes(hhmm) * MINUTE_MS;

  // A wall reading maps to the instant `target - offset`. The offsets two days
  // either side cover every DST change that can touch this date; the largest one
  // gives the earliest instant that can possibly show the reading, whose wall
  // clock is at or before the target. Walking forward from there a minute at a
  // time lands on the normal instant in zero steps, on the transition instant in
  // a spring-forward gap, and on the *first* of two fall-back occurrences.
  const offsetBefore = wallMsAt(timezone, target - 2 * DAY_MS) - (target - 2 * DAY_MS);
  const offsetAfter = wallMsAt(timezone, target + 2 * DAY_MS) - (target + 2 * DAY_MS);
  const earliest = target - Math.max(offsetBefore, offsetAfter);

  let instant = earliest;
  for (let step = 0; step < MAX_SCAN_MINUTES; step += 1) {
    if (wallMsAt(timezone, instant) >= target) return instant;
    instant += MINUTE_MS;
  }
  // Unreachable for a real zone; keep the result finite and on the wanted date.
  return instant;
}

// ---------------------------------------------------------------------------
// The lead and the next leave (§10.2)
// ---------------------------------------------------------------------------

/**
 * §10.2: `leadMin = level >= topupTarget ? minLeadMin : max(minLeadMin,
 * ceil((topupTarget - level) / rate))`, with `rate` from `ratePctPerMin`
 * (rate.ts). Whole minutes.
 */
export function leadMinutes(core: Core, level: number): number {
  const target = core.config.topupTarget;
  const minLead = core.config.minLeadMin;
  if (!(level < target)) return minLead;
  const rate = scheduleDeps.ratePctPerMin(core);
  if (!Number.isFinite(rate) || rate <= 0) return minLead;
  const needed = Math.ceil((target - level) / rate);
  return Math.max(minLead, needed);
}

/**
 * §10.2: the earliest configured leave instant strictly after `core.now`, or
 * `null` when `leave` is empty.
 */
function nextLeaveInstant(core: Core): number | null {
  const timezone = core.config.timezone;
  const leave = core.config.leave;
  const firstDate = localDateAt(timezone, core.now);
  let best: number | null = null;
  // The local dates of now and the seven days after it (§10.2).
  for (let offset = 0; offset < 8; offset += 1) {
    const date = addDays(firstDate, offset);
    const hhmm = leave[weekdayOf(date)];
    if (hhmm === undefined) continue;
    const instant = leaveInstant(timezone, date, hhmm);
    if (instant > core.now && (best === null || instant < best)) best = instant;
  }
  return best;
}

/**
 * §10.2 as `status.next` and `schedule.get.next` report it: the earliest
 * configured leave instant strictly after `core.now` with
 * `startAt = leaveAt - leadMinutes * 60000` and `target = topupTarget`. `null`
 * when `leave` is empty or there is no good reading yet.
 */
export function nextTopup(core: Core): NextInfo | null {
  if (core.reading === null) return null;
  const leaveAt = nextLeaveInstant(core);
  if (leaveAt === null) return null;
  const lead = leadMinutes(core, core.reading.level);
  return {
    leaveAt,
    startAt: leaveAt - lead * MINUTE_MS,
    target: core.config.topupTarget,
  };
}

// ---------------------------------------------------------------------------
// Schedule check (§10.3)
// ---------------------------------------------------------------------------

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
  if (core.reading === null) return;
  if (core.error !== null) return;

  if (core.topup !== null && core.now >= core.topup.leaveAt) {
    await scheduleDeps.finishTopup(core, "leave", runPolicy);
  }
  if (core.topup !== null) return;

  const next = nextTopup(core);
  if (next === null) return;
  if (core.handled.has(next.leaveAt)) return;
  if (core.now < next.startAt || core.now >= next.leaveAt) return;

  core.handled.add(next.leaveAt);
  if (core.reading.plugged) {
    await scheduleDeps.beginTopup(core, next.leaveAt, next.startAt, runPolicy);
  } else {
    core.emit({ type: "skipped", leaveAt: next.leaveAt });
    core.lastSchedule = { leaveAt: next.leaveAt, result: "skipped" };
    writeState(core);
  }
}

// ---------------------------------------------------------------------------
// Jump reconciliation (§10.4)
// ---------------------------------------------------------------------------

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
  if (core.reading === null) return;
  if (core.topup !== null) return;
  if (core.error !== null) return;

  const level = core.reading.level;
  const lead = leadMinutes(core, level);
  const leadMs = lead * MINUTE_MS;
  const timezone = core.config.timezone;
  const leave = core.config.leave;

  const firstDate = localDateAt(timezone, from - 8 * DAY_MS);
  const lastDate = localDateAt(timezone, to + 8 * DAY_MS);
  const dayCount =
    Math.round(
      (Date.UTC(lastDate.year, lastDate.month - 1, lastDate.day) -
        Date.UTC(firstDate.year, firstDate.month - 1, firstDate.day)) /
        DAY_MS,
    ) + 1;

  let best: { leaveAt: number; startAt: number } | null = null;
  for (let offset = 0; offset < dayCount; offset += 1) {
    const date = addDays(firstDate, offset);
    const hhmm = leave[weekdayOf(date)];
    if (hhmm === undefined) continue;
    const leaveAt = leaveInstant(timezone, date, hhmm);
    const startAt = leaveAt - leadMs;
    if (from < startAt && startAt <= to) {
      if (best === null || startAt > best.startAt) best = { leaveAt, startAt };
    }
  }
  if (best === null) return;

  core.handled.add(best.leaveAt);
  if (to < best.leaveAt) {
    if (core.reading.plugged) {
      await scheduleDeps.beginTopup(core, best.leaveAt, best.startAt, runPolicy);
    } else {
      core.emit({ type: "skipped", leaveAt: best.leaveAt });
      core.lastSchedule = { leaveAt: best.leaveAt, result: "skipped" };
      writeState(core);
    }
  } else {
    core.emit({ type: "missed", leaveAt: best.leaveAt });
    core.lastSchedule = { leaveAt: best.leaveAt, result: "missed" };
    writeState(core);
  }
}
