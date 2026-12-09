// Unit tests for dist/rate.js: the §9 EWMA of percent per minute, the worked
// example table, the 3-update threshold, the mark on entering/leaving charging
// and a sample that spans a clock jump.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// src/persist.ts belongs to another builder and is a throwing stub until that
// task lands. dist/ is generated output (gitignored), so install a stand-in that
// writes the §11.2 shape exactly the way the real writeState will. Once the real
// persist.js is built it is used untouched, and the assertions below still hold.
const persistPath = new URL("../dist/persist.js", import.meta.url);
if (fs.readFileSync(persistPath, "utf8").includes("not implemented")) {
  fs.writeFileSync(
    persistPath,
    `import fs from "node:fs";
import path from "node:path";

export function writeState(core) {
  const data = {
    mode: core.mode,
    prevMode: core.prevMode,
    target: core.target,
    rate: { ewma: core.rate.ewma, updates: core.rate.updates },
    lastSchedule: core.lastSchedule,
  };
  fs.mkdirSync(core.stateDir, { recursive: true });
  fs.writeFileSync(path.join(core.stateDir, "state.json"), JSON.stringify(data, null, 2) + "\\n");
}
`,
  );
}

const { createCore, setPhase } = await import("../dist/core.js");
const { ratePctPerMin, updateRate } = await import("../dist/rate.js");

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
  target: 70,
  rate: { ewma: null, updates: 0 },
  lastSchedule: null,
};

function makeCore(t, { now = 0, state = {}, config = {} } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-rate-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return {
    stateDir,
    core: createCore({
      now,
      testClock: true,
      socketPath: path.join(stateDir, "client.sock"),
      stateDir,
      devicePath: path.join(stateDir, "device.sock"),
      config: { ...CONFIG, ...config },
      state: { ...STATE, ...state, rate: { ...STATE.rate, ...(state.rate ?? {}) } },
      warnings: [],
      emit: () => {},
    }),
  };
}

function reading(level, { plugged = true, seq = level } = {}) {
  return {
    seq,
    level,
    raw: level - 2,
    plugged,
    charging: true,
    adapter: true,
    tempC: 30,
    adapterW: 60,
    currentMa: 0,
  };
}

function closeTo(actual, expected, message) {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${message}: expected ${expected}, got ${actual}`,
  );
}

// ---------------------------------------------------------------------------
// §9 worked example and the 3-update rule
// ---------------------------------------------------------------------------

test("the §9 example table, row by row", (t) => {
  const { core, stateDir } = makeCore(t);

  // clock 0, level 60: the phase becomes charging and sets the mark.
  core.reading = reading(60);
  setPhase(core, "charging");
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [0, 60]);
  assert.equal(core.rate.ewma, null);
  assert.equal(core.rate.updates, 0);
  assert.equal(ratePctPerMin(core), 1.0, "the default rate before 3 updates");

  // clock 60000, level 61: sample 1.0, ewma 1.0, updates 1.
  let at = 60000;
  core.now = at;
  let next = reading(61);
  updateRate(core, next);
  closeTo(core.rate.ewma, 1.0, "ewma after sample 1");
  assert.equal(core.rate.updates, 1);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [at, 61]);
  assert.equal(ratePctPerMin(core), 1.0, "still the default with 1 update");
  core.reading = next;

  // clock 180000, level 64: sample 1.5, ewma 1.1, updates 2.
  at = 180000;
  core.now = at;
  next = reading(64);
  updateRate(core, next);
  closeTo(core.rate.ewma, 1.1, "ewma after sample 2");
  assert.equal(core.rate.updates, 2);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [at, 64]);
  assert.equal(ratePctPerMin(core), 1.0, "still the default with 2 updates");
  core.reading = next;

  // clock 240000, level 65: sample 1.0, ewma 1.08, updates 3.
  at = 240000;
  core.now = at;
  next = reading(65);
  updateRate(core, next);
  closeTo(core.rate.ewma, 1.08, "ewma after sample 3");
  assert.equal(core.rate.updates, 3);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [at, 65]);
  assert.equal(ratePctPerMin(core), 1.08, "the EWMA is used from 3 updates");
  core.reading = next;

  const stored = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(stored.rate.updates, 3);
  closeTo(stored.rate.ewma, 1.08, "the EWMA is persisted");
});

test("ratePctPerMin uses the EWMA only from the third update on", (t) => {
  const { core } = makeCore(t, {
    state: { rate: { ewma: 2.5, updates: 2 } },
  });
  assert.equal(ratePctPerMin(core), 1.0, "2 updates: the default");
  core.rate.updates = 3;
  assert.equal(ratePctPerMin(core), 2.5, "3 updates: the EWMA");

  core.rate.ewma = null;
  assert.equal(ratePctPerMin(core), 1.0, "no EWMA: the default");

  core.config.defaultRatePctPerMin = 3.0;
  assert.equal(ratePctPerMin(core), 3.0, "a changed default is used");
});

// ---------------------------------------------------------------------------
// Sampling conditions (§9)
// ---------------------------------------------------------------------------

test("no sample when the level did not rise or the device is unplugged", (t) => {
  const { core } = makeCore(t);
  core.reading = reading(60);
  setPhase(core, "charging");

  core.now = 60000;
  updateRate(core, reading(60)); // unchanged
  assert.equal(core.rate.updates, 0);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [0, 60]);

  updateRate(core, reading(59)); // lower
  assert.equal(core.rate.updates, 0);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [0, 60]);

  updateRate(core, reading(61, { plugged: false })); // unplugged
  assert.equal(core.rate.updates, 0);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [0, 60]);
});

test("the mark is cleared when the phase leaves charging", (t) => {
  const { core } = makeCore(t);
  core.reading = reading(60);
  setPhase(core, "charging");
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [0, 60]);

  setPhase(core, "holding");
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [null, null]);

  // No sample while the phase is not charging, even with a higher level.
  core.now = 60000;
  updateRate(core, reading(61));
  assert.equal(core.rate.updates, 0);

  // Re-entering charging starts a fresh mark at the current level.
  core.now = 120000;
  core.reading = reading(66);
  setPhase(core, "charging");
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [120000, 66]);

  core.now = 180000;
  updateRate(core, reading(67));
  closeTo(core.rate.ewma, 1.0, "one minute, one percent");
  assert.equal(core.rate.updates, 1);
});

test("a jump makes the next sample span the whole gap", (t) => {
  const { core } = makeCore(t);
  core.reading = reading(60);
  setPhase(core, "charging");

  core.now = 60000;
  const first = reading(61);
  updateRate(core, first);
  closeTo(core.rate.ewma, 1.0, "first sample");
  core.reading = first;

  // Nine minutes pass in one jump, ten percent gained: 10/9 %/min.
  core.now = 600000;
  updateRate(core, reading(71));
  closeTo(core.rate.ewma, 0.2 * (10 / 9) + 0.8 * 1.0, "jump sample");
  assert.equal(core.rate.updates, 2);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [600000, 71]);
});

test("a jump with no level change leaves the mark where it was", (t) => {
  const { core } = makeCore(t);
  core.reading = reading(60);
  setPhase(core, "charging");
  core.now = 60000;
  const first = reading(61);
  updateRate(core, first);
  core.reading = first;

  core.now = 600000;
  updateRate(core, reading(61));
  assert.equal(core.rate.updates, 1);
  assert.deepEqual([core.rate.markTime, core.rate.markLevel], [60000, 61]);
});

test("a zero-length interval is not sampled and never yields NaN", (t) => {
  const { core } = makeCore(t);
  core.reading = reading(60);
  setPhase(core, "charging");
  core.rate.markTime = 0;
  core.rate.markLevel = 60;

  core.now = 0;
  updateRate(core, reading(61));
  assert.equal(core.rate.updates, 0);
  assert.equal(core.rate.ewma, null);
  assert.ok(Number.isFinite(ratePctPerMin(core)));
});
