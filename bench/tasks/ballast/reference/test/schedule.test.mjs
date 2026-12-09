// Unit tests for dist/schedule.js: the §10.2 leave instants (Intl only, all
// seven worked examples and the DST edges), the lead, the next leave across
// week boundaries, the §10.3 schedule check, the §10.4 jump reconciliation and
// the top-up start/end decisions.
//
// Extreme inputs covered below: "00:00" and "23:59"; a spring-forward wall time
// that does not exist; a fall-back wall time that happens twice (first
// occurrence); a +05:45 zone; level exactly at, below and above topupTarget;
// minLeadMin 0 and 240; a rate of 0 and a non-finite rate; `now` one ms before,
// exactly at and after a leave instant; an empty `leave`; no good reading; a
// daemon in device-error; a jump window with no leave start, one leave start and
// two; a jump that lands exactly on the leave instant.
//
// policy.ts and rate.ts are stubs while this module is built, so the tests swap
// `scheduleDeps` for small fakes (the test seam of schedule.ts) and restore it
// afterwards.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCore } from "../dist/core.js";
import {
  jumpReconcile,
  leadMinutes,
  leaveInstant,
  nextTopup,
  scheduleCheck,
  scheduleDeps,
} from "../dist/schedule.js";

const T0 = 1797163200000; // 2026-12-12T12:00:00Z, Saturday, the SPEC test clock
const MINUTE = 60000;

const BERLIN_MON = 1797229800000; // §10.2 row 1: 2026-12-14 07:30 CET
const BERLIN_MON_START = 1797227400000; // 06:50 local with lead 40

const READINGS = {
  seq: 1,
  level: 50,
  raw: 48.5,
  plugged: true,
  charging: false,
  adapter: true,
  tempC: 30,
  adapterW: 60,
  currentMa: -100,
};

function config(overrides = {}) {
  return {
    timezone: "Europe/Berlin",
    leave: {},
    topupTarget: 90,
    minLeadMin: 15,
    defaultRatePctPerMin: 1.0,
    ...overrides,
  };
}

function state(overrides = {}) {
  return {
    mode: "hold",
    prevMode: "hold",
    target: 60,
    rate: { ewma: null, updates: 0 },
    lastSchedule: null,
    ...overrides,
  };
}

function makeCore(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-sched-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const events = [];
  const core = createCore({
    now: options.now ?? T0,
    testClock: true,
    socketPath: path.join(stateDir, "d.sock"),
    stateDir,
    devicePath: path.join(stateDir, "dev.sock"),
    config: config(options.config),
    state: state(options.state),
    warnings: [],
    emit: (body) => events.push({ ...body, t: core.now }),
  });
  if (options.level !== undefined || options.reading) {
    core.reading = {
      ...READINGS,
      level: options.level ?? READINGS.level,
      plugged: options.plugged ?? true,
      ...options.reading,
    };
  }
  return { core, events, stateDir };
}

/**
 * Replaces the cross-module calls schedule.ts makes with recording fakes and
 * restores them after the test. The fake top-up mimics §10.5's mode side only.
 */
function fakeDeps(t) {
  const saved = { ...scheduleDeps };
  const calls = { begin: [], finish: [] };
  scheduleDeps.beginTopup = async (core, leaveAt, startAt) => {
    calls.begin.push({ leaveAt, startAt });
    const prev = core.mode;
    core.handled.add(leaveAt);
    core.prevMode = prev;
    core.mode = "topup";
    core.topup = { leaveAt, startAt, reachedTarget: false };
    core.emit({ type: "topup-start", leaveAt, startAt });
    core.emit({ type: "mode", mode: "topup", prev });
  };
  scheduleDeps.finishTopup = async (core, reason) => {
    const running = core.topup;
    calls.finish.push({ leaveAt: running.leaveAt, reason });
    core.emit({ type: "topup-end", leaveAt: running.leaveAt, reason });
    core.lastSchedule = { leaveAt: running.leaveAt, result: "done" };
    core.topup = null;
    const prev = core.mode;
    core.mode = core.prevMode;
    core.emit({ type: "mode", mode: core.mode, prev });
  };
  scheduleDeps.ratePctPerMin = (core) =>
    core.rate.updates >= 3 && core.rate.ewma !== null
      ? core.rate.ewma
      : core.config.defaultRatePctPerMin;
  t.after(() => Object.assign(scheduleDeps, saved));
  return calls;
}

function localReading(timezone, instant) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get("hour")}:${get("minute")}`;
}

// ---------------------------------------------------------------------------
// §10.2 leave instants
// ---------------------------------------------------------------------------

test("leave instants reproduce all seven worked examples of §10.2", () => {
  const rows = [
    ["Europe/Berlin", { year: 2026, month: 12, day: 14 }, "07:30", 1797229800000, "07:30"],
    ["Europe/Berlin", { year: 2026, month: 3, day: 29 }, "02:30", 1774746000000, "03:00"],
    ["Europe/Berlin", { year: 2026, month: 10, day: 25 }, "02:30", 1792888200000, "02:30"],
    ["America/New_York", { year: 2026, month: 3, day: 8 }, "02:30", 1772953200000, "03:00"],
    ["America/New_York", { year: 2026, month: 11, day: 1 }, "01:30", 1793511000000, "01:30"],
    ["Asia/Kathmandu", { year: 2026, month: 12, day: 14 }, "07:30", 1797212700000, "07:30"],
    ["UTC", { year: 2026, month: 12, day: 14 }, "07:30", 1797233400000, "07:30"],
  ];
  for (const [zone, date, hhmm, expected, reading] of rows) {
    assert.equal(leaveInstant(zone, date, hhmm), expected, `${zone} ${hhmm}`);
    assert.equal(
      localReading(zone, expected),
      reading,
      `local reading in ${zone}`,
    );
  }
});

test("a spring-forward wall time resolves to the jump instant", () => {
  // Berlin: 02:00 CET jumps to 03:00 CEST at 01:00Z. 02:00 and 02:59 do not
  // exist; both resolve to 03:00 CEST, the first valid minute after them.
  const date = { year: 2026, month: 3, day: 29 };
  assert.equal(leaveInstant("Europe/Berlin", date, "02:00"), 1774746000000);
  assert.equal(leaveInstant("Europe/Berlin", date, "02:59"), 1774746000000);
  assert.equal(localReading("Europe/Berlin", 1774746000000), "03:00");
  // 01:59 and 03:00 exist: one minute before the gap and the gap's instant.
  assert.equal(leaveInstant("Europe/Berlin", date, "01:59"), 1774746000000 - MINUTE);
  assert.equal(leaveInstant("Europe/Berlin", date, "03:00"), 1774746000000);
});

test("a fall-back wall time takes the first of its two occurrences", () => {
  // Berlin: 03:00 CEST falls back to 02:00 CET at 01:00Z, so 02:30 happens
  // twice. The rule picks the CEST one, one hour before the CET one.
  const date = { year: 2026, month: 10, day: 25 };
  const first = leaveInstant("Europe/Berlin", date, "02:30");
  assert.equal(first, 1792888200000);
  assert.equal(localReading("Europe/Berlin", first), "02:30");
  assert.equal(localReading("Europe/Berlin", first + 3600000), "02:30");
  // The same for New York's 01:30 on 2026-11-01 (EDT, one hour before EST).
  const nyDate = { year: 2026, month: 11, day: 1 };
  const nyFirst = leaveInstant("America/New_York", nyDate, "01:30");
  assert.equal(nyFirst, 1793511000000);
  assert.equal(localReading("America/New_York", nyFirst), "01:30");
  assert.equal(localReading("America/New_York", nyFirst + 3600000), "01:30");
});

test("00:00 and 23:59 resolve on their own local date, +05:45 included", () => {
  const date = { year: 2026, month: 12, day: 14 };
  assert.equal(
    leaveInstant("Europe/Berlin", date, "00:00"),
    Date.UTC(2026, 11, 13, 23, 0),
  );
  assert.equal(
    leaveInstant("Europe/Berlin", date, "23:59"),
    Date.UTC(2026, 11, 14, 22, 59),
  );
  assert.equal(
    leaveInstant("Asia/Kathmandu", date, "00:00"),
    Date.UTC(2026, 11, 13, 18, 15),
  );
  assert.equal(localReading("Asia/Kathmandu", leaveInstant("Asia/Kathmandu", date, "00:00")), "00:00");
  assert.equal(localReading("UTC", leaveInstant("UTC", date, "23:59")), "23:59");
});

// ---------------------------------------------------------------------------
// §10.2 the lead and the next leave
// ---------------------------------------------------------------------------

test("leadMinutes follows §10.2, ceiling and minLeadMin floor", (t) => {
  fakeDeps(t);
  const lead = (level, options) => {
    const { core } = makeCore(t, {
      level,
      config: config({ topupTarget: 90, minLeadMin: 15, ...options }),
      state: state({ rate: { ewma: null, updates: 0 } }),
    });
    return leadMinutes(core, level);
  };
  // The worked examples: level 50 at 1.0 %/min needs 40 minutes.
  assert.equal(lead(50, { defaultRatePctPerMin: 1.0 }), 40);
  assert.equal(lead(50, { defaultRatePctPerMin: 2.0 }), 20);
  // 88 is two below the target: the floor wins.
  assert.equal(lead(88, { defaultRatePctPerMin: 1.0 }), 15);
  // Boundaries: exactly at and above the target, and one below it.
  assert.equal(lead(90, { defaultRatePctPerMin: 1.0 }), 15);
  assert.equal(lead(100, { defaultRatePctPerMin: 1.0 }), 15);
  assert.equal(lead(89, { defaultRatePctPerMin: 1.0 }), 15);
  // Ceiling, not rounding: 40 / 1.4 = 28.57 -> 29.
  assert.equal(lead(50, { defaultRatePctPerMin: 1.4 }), 29);
  // Extremes: level 0, the fastest rate, and a configured minLeadMin.
  assert.equal(lead(0, { defaultRatePctPerMin: 1.0 }), 90);
  assert.equal(lead(50, { defaultRatePctPerMin: 10 }), 15);
  assert.equal(lead(50, { defaultRatePctPerMin: 1.0, minLeadMin: 45 }), 45);
  assert.equal(lead(0, { defaultRatePctPerMin: 1.0, minLeadMin: 240 }), 240);
  // minLeadMin 0 is allowed; a rate of 0 cannot divide, so the floor is used.
  assert.equal(lead(50, { defaultRatePctPerMin: 1.0, minLeadMin: 0 }), 40);
  assert.equal(lead(50, { defaultRatePctPerMin: 0.5 }), 80);
});

test("the rate is 1.08 %/min once the EWMA has 3 updates", (t) => {
  fakeDeps(t);
  const { core } = makeCore(t, {
    level: 50,
    state: state({ rate: { ewma: 2.0, updates: 3 } }),
  });
  // (90 - 50) / 2.0 = 20 minutes, above the floor.
  assert.equal(leadMinutes(core, 50), 20);
  // Below 3 updates the default rate is used, not the ewma.
  core.rate = { ewma: 5.0, updates: 2, markTime: null, markLevel: null };
  assert.equal(leadMinutes(core, 50), 40);
});

test("nextTopup reports the earliest leave strictly after now", (t) => {
  fakeDeps(t);
  const leave = { mon: "07:30", fri: "18:00" };
  const friLeave = Date.UTC(2026, 11, 18, 17, 0); // 18:00 CET
  const nextMon = Date.UTC(2026, 11, 21, 6, 30); // 07:30 CET

  const at = (now) => {
    const { core } = makeCore(t, { now, level: 50, config: config({ leave }) });
    return nextTopup(core);
  };

  // Saturday noon: the next leave is Monday 07:30.
  assert.deepEqual(at(T0), {
    leaveAt: BERLIN_MON,
    startAt: BERLIN_MON_START,
    target: 90,
  });
  // One ms before that leave: still it. Exactly at it: the following Friday.
  assert.equal(at(BERLIN_MON - 1).leaveAt, BERLIN_MON);
  assert.equal(at(BERLIN_MON).leaveAt, friLeave);
  assert.equal(at(BERLIN_MON + 1).leaveAt, friLeave);
  assert.equal(at(friLeave).leaveAt, nextMon);
  assert.equal(at(friLeave + 1).leaveAt, nextMon);
  // A Saturday night after Friday's leave and before Monday's.
  assert.equal(
    at(Date.UTC(2026, 11, 19, 0, 0)).leaveAt,
    nextMon,
  );
  // startAt and target follow the current level and config.
  const { core } = makeCore(t, {
    now: T0,
    level: 88,
    config: config({ leave, topupTarget: 80, minLeadMin: 5 }),
  });
  assert.deepEqual(nextTopup(core), {
    leaveAt: BERLIN_MON,
    startAt: BERLIN_MON - 5 * MINUTE,
    target: 80,
  });
});

test("nextTopup is null without a good reading or without leave days", (t) => {
  fakeDeps(t);
  const noReading = makeCore(t, { config: config({ leave: { mon: "07:30" } }) });
  assert.equal(nextTopup(noReading.core), null);
  const emptyLeave = makeCore(t, { level: 50 });
  assert.equal(nextTopup(emptyLeave.core), null);
});

// ---------------------------------------------------------------------------
// §10.3 the schedule check
// ---------------------------------------------------------------------------

test("scheduleCheck does nothing without a reading or in device-error", async (t) => {
  const calls = fakeDeps(t);
  const noReading = makeCore(t, {
    now: BERLIN_MON_START,
    config: config({ leave: { mon: "07:30" } }),
  });
  await scheduleCheck(noReading.core, async () => {});
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(noReading.events, []);

  const broken = makeCore(t, {
    now: BERLIN_MON_START,
    level: 50,
    config: config({ leave: { mon: "07:30" } }),
  });
  broken.core.error = {
    anchorAt: BERLIN_MON_START,
    attempt: 0,
    nextAttemptAt: BERLIN_MON_START + 2000,
    pendingCharge: true,
    pendingAdapter: true,
  };
  await scheduleCheck(broken.core, async () => {});
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(broken.events, []);
  assert.deepEqual([...broken.core.handled], []);
});

test("scheduleCheck starts a plugged top-up inside [startAt, leaveAt)", async (t) => {
  const calls = fakeDeps(t);
  const { core, events } = makeCore(t, {
    now: BERLIN_MON_START,
    level: 50,
    config: config({ leave: { mon: "07:30" } }),
  });

  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.begin, [
    { leaveAt: BERLIN_MON, startAt: BERLIN_MON_START },
  ]);
  assert.deepEqual([...core.handled], [BERLIN_MON]);
  assert.equal(core.mode, "topup");
  assert.deepEqual(events, [
    { type: "topup-start", leaveAt: BERLIN_MON, startAt: BERLIN_MON_START, t: BERLIN_MON_START },
    { type: "mode", mode: "topup", prev: "hold", t: BERLIN_MON_START },
  ]);

  // Handled at most once per run: a second check does nothing.
  await scheduleCheck(core, async () => {});
  assert.equal(calls.begin.length, 1);
  assert.equal(events.length, 2);
});

test("scheduleCheck starts at once when startAt is in the past", async (t) => {
  const calls = fakeDeps(t);
  const now = BERLIN_MON_START + 20 * MINUTE; // still before the leave
  const { core } = makeCore(t, {
    now,
    level: 50,
    config: config({ leave: { mon: "07:30" } }),
  });
  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.begin, [
    { leaveAt: BERLIN_MON, startAt: BERLIN_MON_START },
  ]);
});

test("scheduleCheck skips an unplugged leave once and writes state.json", async (t) => {
  const calls = fakeDeps(t);
  const now = BERLIN_MON_START;
  const { core, events, stateDir } = makeCore(t, {
    now,
    level: 50,
    plugged: false,
    config: config({ leave: { mon: "07:30" } }),
  });

  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(events, [{ type: "skipped", leaveAt: BERLIN_MON, t: now }]);
  assert.deepEqual(core.lastSchedule, { leaveAt: BERLIN_MON, result: "skipped" });
  const onDisk = JSON.parse(
    fs.readFileSync(path.join(stateDir, "state.json"), "utf8"),
  );
  assert.deepEqual(onDisk.lastSchedule, { leaveAt: BERLIN_MON, result: "skipped" });
  assert.deepEqual([...core.handled], [BERLIN_MON]);

  await scheduleCheck(core, async () => {});
  assert.equal(events.length, 1, "a handled leave is never skipped twice");
});

test("scheduleCheck does nothing outside the window", async (t) => {
  const calls = fakeDeps(t);
  for (const now of [
    BERLIN_MON_START - 1,
    BERLIN_MON,
    BERLIN_MON + 1,
    BERLIN_MON + 86400000,
  ]) {
    const { core, events } = makeCore(t, {
      now,
      level: 50,
      config: config({ leave: { mon: "07:30" } }),
    });
    await scheduleCheck(core, async () => {});
    assert.deepEqual(calls.begin, [], `no start at ${now - BERLIN_MON_START} ms`);
    assert.deepEqual(events, []);
    assert.deepEqual([...core.handled], []);
  }
});

test("a leave handled in a previous run (lastSchedule) is not handled again", async (t) => {
  const calls = fakeDeps(t);
  const { core, events } = makeCore(t, {
    now: BERLIN_MON_START,
    level: 50,
    config: config({ leave: { mon: "07:30" } }),
    state: state({ lastSchedule: { leaveAt: BERLIN_MON, result: "done" } }),
  });
  assert.deepEqual([...core.handled], [BERLIN_MON]);
  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(events, []);
});

test("scheduleCheck ends a running top-up at its leave instant, not before", async (t) => {
  const calls = fakeDeps(t);
  const { core, events } = makeCore(t, {
    now: BERLIN_MON - 1,
    level: 90,
    config: config({ leave: { mon: "07:30" } }),
    state: state({ mode: "topup", prevMode: "hold" }),
  });
  core.topup = { leaveAt: BERLIN_MON, startAt: BERLIN_MON_START, reachedTarget: true };

  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.finish, [], "before the leave the top-up carries on");
  assert.equal(core.topup.leaveAt, BERLIN_MON);

  core.now = BERLIN_MON;
  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.finish, [{ leaveAt: BERLIN_MON, reason: "leave" }]);
  assert.equal(core.topup, null);
  assert.equal(core.mode, "hold");
  assert.deepEqual(core.lastSchedule, { leaveAt: BERLIN_MON, result: "done" });
  assert.deepEqual(events, [
    { type: "topup-end", leaveAt: BERLIN_MON, reason: "leave", t: BERLIN_MON },
    { type: "mode", mode: "hold", prev: "topup", t: BERLIN_MON },
  ]);
});

test("an unplugged leave before the top-up target keeps the top-up running", async (t) => {
  const calls = fakeDeps(t);
  const { core } = makeCore(t, {
    now: BERLIN_MON - 1,
    level: 70,
    plugged: false,
    config: config({ leave: { mon: "07:30" } }),
    state: state({ mode: "topup", prevMode: "hold" }),
  });
  core.topup = { leaveAt: BERLIN_MON, startAt: BERLIN_MON_START, reachedTarget: false };
  await scheduleCheck(core, async () => {});
  assert.deepEqual(calls.finish, []);
  assert.deepEqual(calls.begin, []);
  assert.equal(core.topup.leaveAt, BERLIN_MON);
});

// ---------------------------------------------------------------------------
// §10.4 jump reconciliation
// ---------------------------------------------------------------------------

const WED_LEAVE = Date.UTC(2026, 11, 16, 6, 30); // 2026-12-16 07:30 CET
const WED_START = WED_LEAVE - 40 * MINUTE; // level 50, rate 1.0

test("jumpReconcile starts the top-up whose startAt the jump crossed", async (t) => {
  const calls = fakeDeps(t);
  const { core, events } = makeCore(t, {
    now: WED_START,
    level: 50,
    config: config({ leave: { wed: "07:30" } }),
  });

  await jumpReconcile(core, WED_START - 60 * MINUTE, WED_START, async () => {});
  assert.deepEqual(calls.begin, [{ leaveAt: WED_LEAVE, startAt: WED_START }]);
  assert.deepEqual([...core.handled], [WED_LEAVE]);
  assert.deepEqual(events, [
    { type: "topup-start", leaveAt: WED_LEAVE, startAt: WED_START, t: WED_START },
    { type: "mode", mode: "topup", prev: "hold", t: WED_START },
  ]);

  // The leave is handled, so the next schedule check does not start it again.
  core.topup = null;
  core.mode = "hold";
  core.now = WED_START + MINUTE;
  await scheduleCheck(core, async () => {});
  assert.equal(calls.begin.length, 1, "handled: the check does not start it again");
});

test("jumpReconcile is exclusive at `from` and inclusive at `to`", async (t) => {
  const calls = fakeDeps(t);
  const skip = async () => {};
  // startAt == from: not crossed.
  const a = makeCore(t, { level: 50, config: config({ leave: { wed: "07:30" } }) });
  await jumpReconcile(a.core, WED_START, WED_START + 60 * MINUTE, skip);
  assert.deepEqual(calls.begin, []);
  // startAt == to: crossed.
  const b = makeCore(t, { level: 50, config: config({ leave: { wed: "07:30" } }) });
  await jumpReconcile(b.core, WED_START - 60 * MINUTE, WED_START, skip);
  assert.deepEqual(calls.begin, [{ leaveAt: WED_LEAVE, startAt: WED_START }]);
});

test("jumpReconcile keeps only the largest startAt in the window", async (t) => {
  const calls = fakeDeps(t);
  const tueLeave = Date.UTC(2026, 11, 15, 6, 30);
  const to = WED_START + MINUTE;
  const { core, events } = makeCore(t, {
    now: to,
    level: 50,
    config: config({ leave: { tue: "07:30", wed: "07:30" } }),
  });
  // Monday noon to Wednesday 06:51 catches Tuesday's and Wednesday's starts.
  await jumpReconcile(core, Date.UTC(2026, 11, 14, 12, 0), to, async () => {});
  assert.deepEqual(calls.begin, [{ leaveAt: WED_LEAVE, startAt: WED_START }]);
  assert.deepEqual(
    events.filter((event) => event.type === "topup-start"),
    [{ type: "topup-start", leaveAt: WED_LEAVE, startAt: WED_START, t: to }],
  );
  assert.ok(!core.handled.has(tueLeave));
});

test("jumpReconcile logs missed when the leave passed too", async (t) => {
  const calls = fakeDeps(t);
  const { core, events, stateDir } = makeCore(t, {
    now: WED_LEAVE,
    level: 50,
    config: config({ leave: { wed: "07:30" } }),
  });
  // A jump that lands exactly on the leave instant has passed the start and
  // the leave.
  await jumpReconcile(
    core,
    WED_LEAVE - 2 * 3600000,
    WED_LEAVE,
    async () => {},
  );
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(events, [{ type: "missed", leaveAt: WED_LEAVE, t: WED_LEAVE }]);
  assert.deepEqual(core.lastSchedule, { leaveAt: WED_LEAVE, result: "missed" });
  assert.deepEqual([...core.handled], [WED_LEAVE]);
  const onDisk = JSON.parse(
    fs.readFileSync(path.join(stateDir, "state.json"), "utf8"),
  );
  assert.deepEqual(onDisk.lastSchedule, { leaveAt: WED_LEAVE, result: "missed" });
});

test("jumpReconcile logs skipped when unplugged after the start", async (t) => {
  const calls = fakeDeps(t);
  const to = WED_START + 5 * MINUTE;
  const { core, events } = makeCore(t, {
    now: to,
    level: 50,
    plugged: false,
    config: config({ leave: { wed: "07:30" } }),
  });
  await jumpReconcile(core, WED_START - 3600000, to, async () => {});
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(events, [{ type: "skipped", leaveAt: WED_LEAVE, t: to }]);
  assert.deepEqual(core.lastSchedule, { leaveAt: WED_LEAVE, result: "skipped" });
});

test("jumpReconcile does nothing when no startAt is in the window", async (t) => {
  const calls = fakeDeps(t);
  const { core, events } = makeCore(t, {
    level: 50,
    config: config({ leave: { wed: "07:30" } }),
  });
  // A jump well after Wednesday's start and leave, before the next week's.
  await jumpReconcile(
    core,
    WED_LEAVE + 3600000,
    WED_LEAVE + 3 * 3600000,
    async () => {},
  );
  assert.deepEqual(calls.begin, []);
  assert.deepEqual(events, []);
  assert.deepEqual([...core.handled], []);
});

test("jumpReconcile does nothing without a reading, in device-error or in a top-up", async (t) => {
  const calls = fakeDeps(t);
  const skip = async () => {};
  const from = WED_START - 3600000;
  const to = WED_START;

  const noReading = makeCore(t, { config: config({ leave: { wed: "07:30" } }) });
  await jumpReconcile(noReading.core, from, to, skip);

  const broken = makeCore(t, { level: 50, config: config({ leave: { wed: "07:30" } }) });
  broken.core.error = {
    anchorAt: from,
    attempt: 0,
    nextAttemptAt: to,
    pendingCharge: true,
    pendingAdapter: true,
  };
  await jumpReconcile(broken.core, from, to, skip);

  const running = makeCore(t, {
    level: 50,
    config: config({ leave: { wed: "07:30" } }),
    state: state({ mode: "topup", prevMode: "hold" }),
  });
  running.core.topup = { leaveAt: WED_LEAVE, startAt: WED_START, reachedTarget: false };
  await jumpReconcile(running.core, from, to, skip);

  assert.deepEqual(calls.begin, []);
  assert.deepEqual(noReading.events, []);
  assert.deepEqual(broken.events, []);
  assert.deepEqual(running.events, []);
  assert.deepEqual([...noReading.core.handled], []);
});

test("a jump across several days reconciles over the whole 8-day window", async (t) => {
  const calls = fakeDeps(t);
  const to = WED_START + MINUTE; // after Wednesday's start, before its leave
  const { core } = makeCore(t, {
    now: to,
    level: 50,
    config: config({ leave: { wed: "07:30" } }),
  });
  // from Dec 1 to Dec 16: Wednesday starts on 2, 9 and 16; the latest wins.
  await jumpReconcile(core, Date.UTC(2026, 11, 1, 0, 0), to, async () => {});
  assert.deepEqual(calls.begin, [{ leaveAt: WED_LEAVE, startAt: WED_START }]);
});

test("leadMinutes uses the floor for a rate that cannot divide", (t) => {
  fakeDeps(t);
  const { core } = makeCore(t, { level: 50 });
  scheduleDeps.ratePctPerMin = () => 0;
  assert.equal(leadMinutes(core, 50), 15);
  scheduleDeps.ratePctPerMin = () => Number.NaN;
  assert.equal(leadMinutes(core, 50), 15);
  scheduleDeps.ratePctPerMin = () => Number.POSITIVE_INFINITY;
  assert.equal(leadMinutes(core, 50), 15);
  scheduleDeps.ratePctPerMin = () => -2;
  assert.equal(leadMinutes(core, 50), 15);
});
