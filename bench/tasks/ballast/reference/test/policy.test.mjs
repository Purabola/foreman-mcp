// Unit tests for dist/policy.js: the §8.3 pass order, the §8.6 band tables
// (row by row from the worked example), the §8.3 heat hysteresis, §8.7 full
// mode, §8.4 pause, the §8.5 mode changes and the §7 fail-safe machinery.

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

const { createCore } = await import("../dist/core.js");
const {
  applyClientMode,
  beginTopup,
  cancelTopup,
  enterDeviceError,
  exitDeviceError,
  finishTopup,
  noteAttemptFailed,
  policyPass,
  resetBackoffAnchor,
  sendFailSafe,
} = await import("../dist/policy.js");

const T0 = 1797163200000; // 2026-12-12T12:00:00Z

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

// ---------------------------------------------------------------------------
// Harness: a Core, a simulated device and a command recorder
// ---------------------------------------------------------------------------

/**
 * A core plus a simulated device. `send` records the command and applies it to
 * the device's controls; `report()` builds a fresh reading (a new `seq`) from
 * the device state, so each "poll" shows the controls the device was sent.
 */
function makeRig(
  t,
  {
    level = 50,
    raw,
    plugged = true,
    tempC = 30,
    charging = false,
    adapter = false,
    mode = "hold",
    prevMode,
    target,
    config = {},
    state = {},
    now = T0,
  } = {},
) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-policy-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const coreState = {
    mode,
    ...(prevMode === undefined ? {} : { prevMode }),
    ...(target === undefined ? {} : { target }),
    ...state,
  };
  const events = [];
  const core = createCore({
    now,
    testClock: true,
    socketPath: path.join(stateDir, "client.sock"),
    stateDir,
    devicePath: path.join(stateDir, "device.sock"),
    config: { ...CONFIG, ...config },
    state: { ...STATE, ...coreState, rate: { ...STATE.rate, ...(state.rate ?? {}) } },
    warnings: [],
    emit: (body) => events.push({ ...body, t: core.now }),
  });

  const device = {
    seq: 0,
    level,
    raw: raw ?? level - 2,
    plugged,
    charging,
    adapter,
    tempC,
    adapterW: 60,
    currentMa: 0,
  };
  const commands = [];
  const send = async (_core, op, on) => {
    commands.push([op, on]);
    if (op === "charge") device.charging = on;
    else device.adapter = on;
    return true;
  };
  const report = () => {
    device.seq += 1;
    core.reading = {
      seq: device.seq,
      level: device.level,
      raw: device.raw,
      plugged: device.plugged,
      charging: device.charging,
      adapter: device.adapter,
      tempC: device.tempC,
      adapterW: device.adapterW,
      currentMa: device.currentMa,
    };
    return core.reading;
  };
  report();

  const readState = () =>
    JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const eventTypes = () => events.map((event) => event.type);

  return { core, events, stateDir, device, commands, send, report, readState, eventTypes };
}

/** A `runPolicy` spy that also runs the real pass, as the daemon's guard does. */
function realRunPolicy(core, send) {
  const calls = { count: 0 };
  const run = async () => {
    calls.count += 1;
    await policyPass(core, send);
  };
  return { run, calls };
}

// ---------------------------------------------------------------------------
// §8.6 band actions
// ---------------------------------------------------------------------------

test("the §8.6 worked example, poll by poll", async (t) => {
  const rig = makeRig(t, { level: 50, target: 60 });
  const rows = [
    { level: 50, action: "charge", phase: "charging", commands: [["charge", true], ["adapter", true]] },
    { level: 58, action: "charge", phase: "charging", commands: [] },
    { level: 66, action: "sail", phase: "sailing", commands: [["charge", false], ["adapter", false]] },
    { level: 61, action: "sail", phase: "sailing", commands: [] },
    { level: 58, action: "hold", phase: "holding", commands: [["adapter", true]] },
    { level: 54, action: "charge", phase: "charging", commands: [["charge", true]] },
  ];

  for (const [index, row] of rows.entries()) {
    rig.device.level = row.level;
    rig.report();
    rig.commands.length = 0;
    await policyPass(rig.core, rig.send);
    const poll = index + 1;
    assert.equal(rig.core.band, row.action, `poll ${poll} action`);
    assert.equal(rig.core.phase, row.phase, `poll ${poll} phase`);
    assert.deepEqual(rig.commands, row.commands, `poll ${poll} commands`);
  }

  assert.deepEqual(rig.eventTypes(), ["phase", "phase", "phase", "phase"]);
  assert.deepEqual(
    rig.events.map((event) => event.phase),
    ["charging", "sailing", "holding", "charging"],
  );
});

test("hold bands: boundaries at T+2 and T-5, and the sticky rows", async (t) => {
  const cases = [
    { band: "none", level: 62, action: "hold" },
    { band: "none", level: 63, action: "sail" },
    { band: "none", level: 56, action: "hold" },
    { band: "none", level: 55, action: "charge" },
    { band: "charge", level: 59, action: "charge" },
    { band: "sail", level: 61, action: "sail" },
    { band: "sail", level: 60, action: "hold" },
    { band: "charge", level: 60, action: "hold" },
  ];
  for (const { band, level, action } of cases) {
    const rig = makeRig(t, { level, target: 60 });
    rig.core.band = band;
    await policyPass(rig.core, rig.send);
    assert.equal(rig.core.band, action, `band ${band} level ${level}`);
  }
});

test("a top-up uses topupTarget and never sails", async (t) => {
  const rig = makeRig(t, {
    mode: "topup",
    prevMode: "hold",
    level: 95,
    charging: true,
    adapter: true,
  });
  rig.core.topup = { leaveAt: T0 + 60000, startAt: T0, reachedTarget: false };
  const cases = [
    { level: 95, action: "hold", phase: "holding" },
    { level: 90, action: "hold", phase: "holding" },
    { level: 88, action: "hold", phase: "holding" },
    { level: 85, action: "charge", phase: "charging" },
    { level: 84, action: "charge", phase: "charging" },
  ];
  for (const { level, action, phase } of cases) {
    rig.device.level = level;
    rig.report();
    await policyPass(rig.core, rig.send);
    assert.equal(rig.core.band, action, `level ${level} action`);
    assert.equal(rig.core.phase, phase, `level ${level} phase`);
  }
  assert.equal(rig.core.topup.reachedTarget, true, "level >= topupTarget was seen");

  // A previous `sail` memory does not sail a top-up.
  rig.core.band = "sail";
  rig.device.level = 91;
  rig.report();
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.band, "hold");
  assert.equal(rig.core.phase, "holding");
});

// ---------------------------------------------------------------------------
// §8.3 step 5: heat guard
// ---------------------------------------------------------------------------

test("heat guard turns on at 40 and off at 37, and leaves the band memory alone", async (t) => {
  const rig = makeRig(t, { level: 58, tempC: 40, charging: true, adapter: true, target: 60 });
  rig.core.band = "charge";

  // 40.0 exactly: heat-hold, charge off, adapter stays on, band untouched.
  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.heated, true);
  assert.equal(rig.core.phase, "heat-hold");
  assert.deepEqual(rig.commands, [["charge", false]]);
  assert.equal(rig.core.band, "charge");

  // Between the two thresholds the flag keeps its value.
  rig.device.tempC = 39;
  rig.report();
  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.heated, true);
  assert.equal(rig.core.phase, "heat-hold");
  assert.deepEqual(rig.commands, []);

  // 37.0 exactly clears it; the remembered `charge` band resumes.
  rig.device.tempC = 37;
  rig.report();
  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.heated, false);
  assert.equal(rig.core.band, "charge");
  assert.equal(rig.core.phase, "charging");
  assert.deepEqual(rig.commands, [["charge", true]]);

  // A fresh 36.9 does not heat again, and a fresh sail-free hold would hold.
  assert.equal(rig.core.heated, false);
});

test("a comfortable temperature never sets the heat flag", async (t) => {
  const rig = makeRig(t, { level: 50, tempC: 36.9 });
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.heated, false);
  assert.equal(rig.core.phase, "charging");
});

// ---------------------------------------------------------------------------
// §8.7 full mode
// ---------------------------------------------------------------------------

test("full charges to 100, holds there, and unplugging after 100 returns to prevMode", async (t) => {
  const rig = makeRig(t, { mode: "full", prevMode: "hold", level: 99, adapter: true });

  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.reached100, false);
  assert.equal(rig.core.phase, "charging");
  assert.deepEqual(rig.commands, [["charge", true]]);

  rig.device.level = 100;
  rig.report();
  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.reached100, true);
  assert.equal(rig.core.phase, "holding");
  assert.deepEqual(rig.commands, [["charge", false]]);

  // A dip below 100 charges again, without clearing the flag.
  rig.device.level = 99;
  rig.report();
  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.phase, "charging");
  assert.deepEqual(rig.commands, [["charge", true]]);
  assert.equal(rig.core.reached100, true);

  // Unplug after 100: back to the previous mode, phase on-battery.
  rig.device.plugged = false;
  rig.report();
  rig.commands.length = 0;
  rig.events.length = 0;
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.mode, "hold");
  assert.equal(rig.core.prevMode, "hold");
  assert.equal(rig.core.reached100, false);
  assert.equal(rig.core.phase, "on-battery");
  assert.deepEqual(rig.commands, []);
  assert.deepEqual(rig.eventTypes(), ["mode", "phase"]);
  assert.deepEqual(rig.events[0], { type: "mode", mode: "hold", prev: "full", t: T0 });
  assert.equal(rig.events[1].phase, "on-battery");
  assert.equal(rig.readState().mode, "hold");
});

test("unplugging full mode before 100 keeps the mode and the flag stays clear", async (t) => {
  const rig = makeRig(t, { mode: "full", prevMode: "hold", level: 50, plugged: false });
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.mode, "full");
  assert.equal(rig.core.phase, "on-battery");
  assert.equal(rig.core.reached100, false);
  assert.deepEqual(rig.eventTypes(), ["phase"]);

  // Plugging in again resumes the charge.
  rig.device.plugged = true;
  rig.report();
  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.phase, "charging");
});

// ---------------------------------------------------------------------------
// §8.4 pause
// ---------------------------------------------------------------------------

test("pause sends the pair once, then nothing, and again on re-entry", async (t) => {
  const rig = makeRig(t, { mode: "pause", prevMode: "hold", level: 40 });
  const { run } = realRunPolicy(rig.core, rig.send);

  await policyPass(rig.core, rig.send);
  assert.equal(rig.core.phase, "paused");
  assert.deepEqual(rig.commands, [["charge", true], ["adapter", true]]);

  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.deepEqual(rig.commands, [], "no command while the phase stays paused");

  // Even when the device changes its controls: pause hands off completely.
  rig.device.charging = false;
  rig.report();
  rig.commands.length = 0;
  await policyPass(rig.core, rig.send);
  assert.deepEqual(rig.commands, []);

  // Leaving pause and coming back sends the pair again.
  rig.device.charging = false;
  rig.device.adapter = false;
  rig.report();
  await applyClientMode(rig.core, "hold", undefined, run);
  assert.equal(rig.core.phase, "charging");

  rig.device.charging = false;
  rig.device.adapter = false;
  rig.report();
  rig.commands.length = 0;
  await applyClientMode(rig.core, "pause", undefined, run);
  assert.equal(rig.core.phase, "paused");
  assert.deepEqual(rig.commands, [["charge", true], ["adapter", true]]);
});

test("a failed pause command is not retried while the phase stays paused", async (t) => {
  const rig = makeRig(t, { mode: "pause", level: 40 });
  const failing = async () => false;
  await policyPass(rig.core, failing);
  assert.equal(rig.core.phase, "paused");

  const retried = [];
  const send = async (_core, op, on) => {
    retried.push([op, on]);
    return true;
  };
  await policyPass(rig.core, send);
  assert.deepEqual(retried, []);
});

// ---------------------------------------------------------------------------
// §8.2 sending rules
// ---------------------------------------------------------------------------

test("only differing controls are sent, charge before adapter", async (t) => {
  const both = makeRig(t, { level: 50, target: 60, charging: false, adapter: false });
  await policyPass(both.core, both.send);
  assert.deepEqual(both.commands, [["charge", true], ["adapter", true]]);

  const adapterOnly = makeRig(t, { level: 50, target: 60, charging: true, adapter: false });
  await policyPass(adapterOnly.core, adapterOnly.send);
  assert.deepEqual(adapterOnly.commands, [["adapter", true]]);

  const chargeOnly = makeRig(t, { level: 50, target: 60, charging: false, adapter: true });
  await policyPass(chargeOnly.core, chargeOnly.send);
  assert.deepEqual(chargeOnly.commands, [["charge", true]]);
});

test("commands are compared with the reading, so a failed one is retried", async (t) => {
  const rig = makeRig(t, { level: 50, target: 60, charging: false, adapter: false });
  const attempts = [];
  const send = async (_core, op, on) => {
    attempts.push([op, on]);
    return false;
  };
  await policyPass(rig.core, send);
  await policyPass(rig.core, send);
  assert.deepEqual(attempts, [
    ["charge", true],
    ["adapter", true],
    ["charge", true],
    ["adapter", true],
  ]);
});

test("on-battery and starting send nothing", async (t) => {
  const battery = makeRig(t, { level: 20, target: 60, plugged: false });
  await policyPass(battery.core, battery.send);
  assert.equal(battery.core.phase, "on-battery");
  assert.deepEqual(battery.commands, []);
  assert.equal(battery.core.band, "none", "band memory is not touched");

  const starting = makeRig(t, { level: 20 });
  starting.core.reading = null;
  starting.commands.length = 0;
  await policyPass(starting.core, starting.send);
  assert.equal(starting.core.phase, "starting");
  assert.deepEqual(starting.commands, []);
});

// ---------------------------------------------------------------------------
// §8.5 mode changes
// ---------------------------------------------------------------------------

test("a client mode change takes effect at once: event, state, follow-up pass", async (t) => {
  const rig = makeRig(t, { mode: "hold", prevMode: "hold", level: 50, target: 60 });
  const { run, calls } = realRunPolicy(rig.core, rig.send);

  rig.events.length = 0;
  await applyClientMode(rig.core, "full", undefined, run);
  assert.equal(calls.count, 1);
  assert.equal(rig.core.mode, "full");
  assert.equal(rig.core.prevMode, "hold");
  assert.deepEqual(rig.eventTypes(), ["mode", "phase"]);
  assert.deepEqual(rig.events[0], { type: "mode", mode: "full", prev: "hold", t: T0 });
  assert.equal(rig.core.phase, "charging");
  assert.equal(rig.readState().mode, "full");
  assert.equal(rig.readState().prevMode, "hold");
});

test("mode hold with a new target changes only the target; same target does nothing", async (t) => {
  const rig = makeRig(t, { mode: "hold", level: 50, target: 60, charging: false, adapter: true });
  const { run, calls } = realRunPolicy(rig.core, rig.send);

  rig.events.length = 0;
  await applyClientMode(rig.core, "hold", 70, run);
  assert.equal(rig.core.target, 70);
  assert.equal(rig.core.mode, "hold");
  assert.deepEqual(
    rig.events.filter((event) => event.type === "mode"),
    [],
    "no mode event for a target-only change",
  );
  assert.equal(calls.count, 1, "the follow-up pass still runs");
  assert.equal(rig.readState().target, 70);
  assert.equal(rig.core.phase, "charging");

  // Same mode and same target: nothing happens at all, not even a write.
  const stateFile = path.join(rig.stateDir, "state.json");
  fs.rmSync(stateFile);
  await applyClientMode(rig.core, "hold", 70, run);
  assert.equal(calls.count, 1, "no follow-up pass");
  assert.equal(fs.existsSync(stateFile), false, "no state write");

  // A mode command without a target keeps the target.
  await applyClientMode(rig.core, "hold", undefined, run);
  assert.equal(rig.core.target, 70);
  assert.equal(calls.count, 1);
});

test("pause keeps prevMode; a full request from pause makes pause the prevMode", async (t) => {
  const rig = makeRig(t, { mode: "hold", prevMode: "hold", level: 50 });
  const { run } = realRunPolicy(rig.core, rig.send);

  await applyClientMode(rig.core, "pause", undefined, run);
  assert.equal(rig.core.mode, "pause");
  assert.equal(rig.core.prevMode, "hold");

  await applyClientMode(rig.core, "full", undefined, run);
  assert.equal(rig.core.mode, "full");
  assert.equal(rig.core.prevMode, "pause", "base was pause, so prevMode = pause");
});

test("a client mode during a top-up cancels it and logs topup-end, mode, then phase", async (t) => {
  const rig = makeRig(t, { mode: "hold", prevMode: "hold", level: 95, target: 60 });
  const { run } = realRunPolicy(rig.core, rig.send);

  await beginTopup(rig.core, T0 + 600000, T0 + 300000, run);
  assert.equal(rig.core.mode, "topup");
  assert.equal(rig.core.prevMode, "hold");
  assert.equal(rig.core.topup.reachedTarget, true);
  assert.equal(rig.core.phase, "holding");

  rig.events.length = 0;
  await applyClientMode(rig.core, "full", undefined, run);
  assert.equal(rig.core.mode, "full");
  assert.equal(rig.core.prevMode, "hold", "base is the top-up's prevMode");
  assert.equal(rig.core.topup, null);
  assert.deepEqual(rig.core.lastSchedule, { leaveAt: T0 + 600000, result: "cancelled" });
  assert.deepEqual(rig.eventTypes(), ["topup-end", "mode", "phase"]);
  assert.deepEqual(rig.events[0], {
    type: "topup-end",
    leaveAt: T0 + 600000,
    reason: "cancelled",
    t: T0,
  });
  assert.deepEqual(rig.events[1], { type: "mode", mode: "full", prev: "topup", t: T0 });
  assert.equal(rig.readState().lastSchedule.result, "cancelled");
  assert.equal(rig.readState().mode, "full");
});

test("a client mode command for the base mode still ends the top-up", async (t) => {
  const rig = makeRig(t, { mode: "hold", prevMode: "hold", level: 80, target: 60 });
  const { run } = realRunPolicy(rig.core, rig.send);
  await beginTopup(rig.core, T0 + 600000, T0 + 300000, run);

  rig.events.length = 0;
  await applyClientMode(rig.core, "hold", undefined, run);
  assert.equal(rig.core.mode, "hold");
  assert.equal(rig.core.prevMode, "hold");
  assert.deepEqual(rig.eventTypes(), ["topup-end", "mode", "phase"]);
  assert.deepEqual(rig.events[1], { type: "mode", mode: "hold", prev: "topup", t: T0 });
});

test("a mode command for the mode already in force changes nothing and logs nothing", async (t) => {
  const rig = makeRig(t, { mode: "full", prevMode: "hold", level: 80 });
  const { run, calls } = realRunPolicy(rig.core, rig.send);
  rig.events.length = 0;
  await applyClientMode(rig.core, "full", undefined, run);
  assert.deepEqual(rig.events, []);
  assert.equal(calls.count, 0);
  assert.equal(rig.core.mode, "full");
});

// ---------------------------------------------------------------------------
// §10.5 top-up start and end
// ---------------------------------------------------------------------------

test("beginTopup logs topup-start then mode then the pass's phase", async (t) => {
  const rig = makeRig(t, { mode: "hold", level: 70, target: 60 });
  const { run } = realRunPolicy(rig.core, rig.send);

  rig.events.length = 0;
  await beginTopup(rig.core, T0 + 600000, T0 + 300000, run);
  assert.equal(rig.core.mode, "topup");
  assert.equal(rig.core.prevMode, "hold");
  assert.deepEqual(rig.core.topup, {
    leaveAt: T0 + 600000,
    startAt: T0 + 300000,
    reachedTarget: false,
  });
  assert.equal(rig.core.handled.has(T0 + 600000), true);
  assert.deepEqual(rig.eventTypes(), ["topup-start", "mode", "phase"]);
  assert.deepEqual(rig.events[0], {
    type: "topup-start",
    leaveAt: T0 + 600000,
    startAt: T0 + 300000,
    t: T0,
  });
  assert.equal(rig.readState().mode, "topup");
});

test("finishTopup restores prevMode and records done", async (t) => {
  const rig = makeRig(t, {
    mode: "topup",
    prevMode: "hold",
    level: 95,
    charging: false,
    adapter: true,
  });
  rig.core.topup = { leaveAt: T0 + 600000, startAt: T0, reachedTarget: true };
  const { run } = realRunPolicy(rig.core, rig.send);

  rig.events.length = 0;
  await finishTopup(rig.core, "leave", run);
  assert.equal(rig.core.mode, "hold");
  assert.equal(rig.core.topup, null);
  assert.deepEqual(rig.core.lastSchedule, { leaveAt: T0 + 600000, result: "done" });
  assert.deepEqual(rig.eventTypes(), ["topup-end", "mode", "phase"]);
  assert.deepEqual(rig.events[0], {
    type: "topup-end",
    leaveAt: T0 + 600000,
    reason: "leave",
    t: T0,
  });
  assert.equal(rig.readState().lastSchedule.result, "done");
  // §11.2: the restored mode is on disk as soon as the top-up ends.
  assert.equal(rig.readState().mode, "hold");
  assert.equal(rig.readState().prevMode, "hold");
});

test("unplugging a top-up at or above topupTarget ends it; below it does not", async (t) => {
  const ended = makeRig(t, {
    mode: "topup",
    prevMode: "hold",
    level: 90,
    plugged: false,
  });
  ended.core.topup = { leaveAt: T0 + 600000, startAt: T0, reachedTarget: true };
  ended.events.length = 0;
  await policyPass(ended.core, ended.send);
  assert.equal(ended.core.topup, null);
  assert.equal(ended.core.mode, "hold");
  assert.deepEqual(ended.core.lastSchedule, { leaveAt: T0 + 600000, result: "done" });
  assert.deepEqual(ended.eventTypes(), ["topup-end", "mode", "phase"]);
  assert.deepEqual(ended.events[0], {
    type: "topup-end",
    leaveAt: T0 + 600000,
    reason: "unplug",
    t: T0,
  });
  assert.equal(ended.core.phase, "on-battery");
  assert.equal(ended.readState().mode, "hold", "state.json has the restored mode");

  const running = makeRig(t, {
    mode: "topup",
    prevMode: "hold",
    level: 50,
    plugged: false,
  });
  running.core.topup = { leaveAt: T0 + 600000, startAt: T0, reachedTarget: false };
  await policyPass(running.core, running.send);
  assert.notEqual(running.core.topup, null, "the top-up carries on");
  assert.equal(running.core.phase, "on-battery");
  assert.deepEqual(running.commands, []);
});

test("cancelTopup leaves the mode alone for the caller's mode event", async (t) => {
  const rig = makeRig(t, { mode: "topup", prevMode: "hold", level: 50 });
  rig.core.topup = { leaveAt: T0 + 600000, startAt: T0, reachedTarget: false };
  rig.events.length = 0;
  cancelTopup(rig.core);
  assert.equal(rig.core.mode, "topup");
  assert.equal(rig.core.topup, null);
  assert.deepEqual(rig.core.lastSchedule, { leaveAt: T0 + 600000, result: "cancelled" });
  assert.deepEqual(rig.eventTypes(), ["topup-end"]);
});

// ---------------------------------------------------------------------------
// §7 device-error fail-safe and §7.1 backoff
// ---------------------------------------------------------------------------

test("enterDeviceError logs the error, sets the phase and opens the backoff", async (t) => {
  const rig = makeRig(t, { level: 50 });
  rig.events.length = 0;
  enterDeviceError(rig.core, "timeout");
  assert.deepEqual(rig.eventTypes(), ["device-error", "phase"]);
  assert.deepEqual(rig.events[0], { type: "device-error", reason: "timeout", t: T0 });
  assert.equal(rig.events[1].phase, "device-error");
  assert.deepEqual(rig.core.error, {
    anchorAt: T0,
    attempt: 0,
    nextAttemptAt: T0 + 2000,
    pendingCharge: true,
    pendingAdapter: true,
  });
});

test("sendFailSafe sends charge then adapter and keeps a failed one pending", async (t) => {
  const rig = makeRig(t, { level: 50 });
  enterDeviceError(rig.core, "connect");

  const sent = [];
  const send = async (_core, op, on) => {
    sent.push([op, on]);
    return op === "adapter";
  };
  await sendFailSafe(rig.core, send);
  assert.deepEqual(sent, [["charge", true], ["adapter", true]]);
  assert.equal(rig.core.error.pendingCharge, true);
  assert.equal(rig.core.error.pendingAdapter, false);

  sent.length = 0;
  const ok = async (_core, op, on) => {
    sent.push([op, on]);
    return true;
  };
  await sendFailSafe(rig.core, ok);
  assert.deepEqual(sent, [["charge", true]], "only the pending one is retried");
  assert.equal(rig.core.error.pendingCharge, false);
});

test("the backoff schedule follows the §7.1 table", async (t) => {
  const E = T0;
  const rig = makeRig(t, { level: 50 });
  enterDeviceError(rig.core, "timeout");
  assert.equal(rig.core.error.nextAttemptAt, E + 2000);

  const attempts = [];
  for (const at of [2000, 6000, 14000, 30000, 62000, 122000]) {
    rig.core.now = E + at;
    noteAttemptFailed(rig.core);
    attempts.push(rig.core.error.nextAttemptAt);
  }
  assert.deepEqual(
    attempts,
    [6000, 14000, 30000, 62000, 122000, 182000].map((at) => E + at),
  );
  assert.equal(rig.core.error.attempt, 6);
  assert.equal(rig.core.error.nextAttemptAt, E + 182000);
  assert.equal(rig.core.error.anchorAt, E);
});

test("resetBackoffAnchor restarts the schedule at the landing time without an event", async (t) => {
  const rig = makeRig(t, { level: 50 });
  enterDeviceError(rig.core, "timeout");
  rig.core.error.attempt = 3;
  rig.events.length = 0;

  resetBackoffAnchor(rig.core, 102000);
  assert.equal(rig.core.error.anchorAt, 102000);
  assert.equal(rig.core.error.attempt, 0);
  assert.equal(rig.core.error.nextAttemptAt, 104000);
  assert.equal(rig.core.error.pendingCharge, true);
  assert.equal(rig.core.error.pendingAdapter, true);
  assert.deepEqual(rig.events, [], "a jump during an error logs nothing");

  // Not in an error: nothing happens.
  rig.core.error = null;
  resetBackoffAnchor(rig.core, 500000);
  assert.equal(rig.core.error, null);
});

test("exitDeviceError logs device-ok once and clears the error", async (t) => {
  const rig = makeRig(t, { level: 50 });
  enterDeviceError(rig.core, "parse");
  rig.events.length = 0;
  exitDeviceError(rig.core);
  assert.deepEqual(rig.events, [{ type: "device-ok", t: T0 }]);
  assert.equal(rig.core.error, null);
  exitDeviceError(rig.core);
  assert.deepEqual(rig.events, [{ type: "device-ok", t: T0 }]);
});
