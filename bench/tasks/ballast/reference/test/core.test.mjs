// Unit tests for dist/core.js: the shared state, the §9 phase/mark hook, the
// §6.4 failure counter, the §3 poll grid and the §7.1 backoff table.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BACKOFF_MS,
  backoffDelayAfter,
  createCore,
  gridInstantsBetween,
  nextDueInstant,
  nextGridInstant,
  noteReadAttempt,
  setPhase,
} from "../dist/core.js";

const T0 = 1797163200000; // 2026-12-12T12:00:00Z, the SPEC's default test clock

const CONFIG = {
  timezone: "UTC",
  leave: {},
  topupTarget: 90,
  minLeadMin: 15,
  defaultRatePctPerMin: 1.0,
};

const STATE = {
  mode: "hold",
  prevMode: "hold",
  target: 60,
  rate: { ewma: null, updates: 0 },
  lastSchedule: null,
};

const READING = {
  seq: 1,
  level: 58,
  raw: 55.4,
  plugged: true,
  charging: false,
  adapter: true,
  tempC: 31.5,
  adapterW: 60,
  currentMa: -120,
};

function makeCore(overrides = {}) {
  const events = [];
  const core = createCore({
    now: T0,
    testClock: true,
    socketPath: "/tmp/core-test.sock",
    stateDir: "/tmp/core-test",
    devicePath: "/tmp/core-test-dev.sock",
    config: CONFIG,
    state: STATE,
    warnings: [],
    emit: (body) => events.push({ ...body, t: core.now }),
    ...overrides,
  });
  return { core, events };
}

test("starts in the startup state the spec describes", () => {
  const { core } = makeCore();
  assert.equal(core.phase, "starting");
  assert.equal(core.band, "none");
  assert.equal(core.heated, false);
  assert.equal(core.reached100, false);
  assert.equal(core.topup, null);
  assert.equal(core.reading, null);
  assert.equal(core.lastSeq, null);
  assert.equal(core.failures, 0);
  assert.equal(core.deviceOk, false);
  assert.equal(core.lastOkAt, null);
  assert.equal(core.error, null);
  assert.equal(core.start, T0);
  assert.deepEqual([...core.handled], []);
  assert.deepEqual(core.rate, { ewma: null, updates: 0, markTime: null, markLevel: null });
});

test("keeps persisted state and seeds handled with lastSchedule", () => {
  const { core } = makeCore({
    state: {
      mode: "hold",
      prevMode: "full",
      target: 70,
      rate: { ewma: 1.08, updates: 3 },
      lastSchedule: { leaveAt: 1797229800000, result: "done" },
    },
  });
  assert.equal(core.target, 70);
  assert.equal(core.prevMode, "full");
  assert.equal(core.rate.ewma, 1.08);
  assert.equal(core.rate.updates, 3);
  assert.deepEqual([...core.handled], [1797229800000]);
});

test("does not alias the config object it is given", () => {
  const config = { ...CONFIG, leave: { mon: "07:30" } };
  const { core } = makeCore({ config });
  core.config.leave.mon = "08:00";
  assert.equal(config.leave.mon, "07:30");
});

test("setPhase emits once per change and keeps the §9 mark", () => {
  const { core, events } = makeCore();
  core.now = T0 + 10000;
  core.reading = READING;

  setPhase(core, "charging");
  assert.deepEqual(events, [
    { type: "phase", phase: "charging", prev: "starting", t: T0 + 10000 },
  ]);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [T0 + 10000, 58]);

  setPhase(core, "charging");
  assert.equal(events.length, 1);

  setPhase(core, "holding");
  assert.equal(events[1].prev, "charging");
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [null, null]);
});

test("noteReadAttempt counts bad readings and resets on a good one", () => {
  const { core } = makeCore();
  core.now = T0;
  noteReadAttempt(core, { ok: false, reason: "timeout" });
  noteReadAttempt(core, { ok: false, reason: "parse" });
  noteReadAttempt(core, { ok: false, reason: "stale" });
  assert.equal(core.failures, 3);
  assert.equal(core.deviceOk, false);
  assert.equal(core.lastOkAt, null);

  core.now = T0 + 6000;
  noteReadAttempt(core, { ok: true, reading: READING });
  assert.equal(core.failures, 0);
  assert.equal(core.deviceOk, true);
  assert.equal(core.lastOkAt, T0 + 6000);
  assert.equal(core.reading, null, "adopting the reading is the caller's job");
});

test("the poll grid is start + 2000k, never the start instant itself", () => {
  const { core } = makeCore();
  assert.equal(nextGridInstant(core, T0), T0 + 2000);
  assert.equal(nextGridInstant(core, T0 + 1999), T0 + 2000);
  assert.equal(nextGridInstant(core, T0 + 2000), T0 + 4000);
  assert.deepEqual(gridInstantsBetween(core, T0, T0 + 5000), [
    T0 + 2000,
    T0 + 4000,
  ]);
  assert.deepEqual(gridInstantsBetween(core, T0 + 2000, T0 + 4000), [T0 + 4000]);
  assert.equal(nextDueInstant(core), T0 + 2000);
});

test("nextDueInstant follows the backoff attempts inside device-error", () => {
  const { core } = makeCore();
  core.now = T0 + 3000;
  core.error = {
    anchorAt: T0,
    attempt: 1,
    nextAttemptAt: T0 + 6000,
    pendingCharge: false,
    pendingAdapter: false,
  };
  assert.equal(nextDueInstant(core), T0 + 6000);
});

test("backoff delays reproduce the §7.1 table", () => {
  const E = 0;
  const expected = [2000, 6000, 14000, 30000, 62000, 122000, 182000];
  let at = E + BACKOFF_MS[0];
  const got = [at];
  for (let attempt = 1; attempt < expected.length; attempt += 1) {
    at += backoffDelayAfter(attempt);
    got.push(at);
  }
  assert.deepEqual(got, expected);
  assert.equal(backoffDelayAfter(5), 60000);
  assert.equal(backoffDelayAfter(9), 60000);
});

test("a jump that lands in device-error restarts the table from the landing time", () => {
  // §3.2: after a landing attempt at `to`, the next attempts are to+2000,
  // to+6000, to+14000, ... — the offsets of entering the error at `to`.
  const to = 102000;
  let at = to + BACKOFF_MS[0];
  const got = [at];
  for (let attempt = 1; attempt < 4; attempt += 1) {
    at += backoffDelayAfter(attempt);
    got.push(at);
  }
  assert.deepEqual(got, [104000, 108000, 116000, 132000]);
});
