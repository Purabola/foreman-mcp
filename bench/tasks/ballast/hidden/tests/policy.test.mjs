// policy: the band actions of SPEC §8.6, full mode (§8.7), pause (§8.4),
// the heat guard (§8.3 step 5), on-battery and the command-diff rule (§8.2).
//
// Every test is black box: it starts dist/daemon.js against a fresh device,
// drives clock time through clock.advance and reads the device's command log.
// Commands are counted exactly, so each test snapshots device.commands around
// each step.
//
// Extreme inputs worth remembering here: levels exactly on the band edges
// (T-5, T-4, T+2, T+3), levels 0 and 100, temperatures exactly 40.0, 38 and
// 37.0, an unplugged device at a low level, pause with both controls already
// in the wanted state, and a raw value far below level (§5: level wins).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { advance, connect, readEvents, readJson, status } from "../lib/client.mjs";
import { POLL_MS } from "../lib/env.mjs";

const pairs = (commands) => commands.map((command) => [command.op, command.on]);

/** The commands sent since `before` (a device.commands.length snapshot). */
function since(device, before) {
  return pairs(device.commands.slice(before));
}

test("policy: the SPEC 8.6 worked example runs poll by poll", async (t) => {
  const device = await startDevice({ level: 50, charging: false, adapter: false });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  // Poll 1 (startup): L 50, previous none -> charge.
  assert.equal((await status(client)).phase, "charging");
  assert.deepEqual(pairs(device.commands), [
    ["charge", true],
    ["adapter", true],
  ]);
  assert.equal(device.reads, 1);

  const expected = [
    { level: 58, phase: "charging", commands: [] },
    { level: 66, phase: "sailing", commands: [["charge", false], ["adapter", false]] },
    { level: 61, phase: "sailing", commands: [] },
    { level: 58, phase: "holding", commands: [["adapter", true]] },
    { level: 54, phase: "charging", commands: [["charge", true]] },
  ];

  for (const [index, step] of expected.entries()) {
    device.set({ level: step.level });
    const before = device.commands.length;
    await advance(client, POLL_MS);
    const current = await status(client);
    assert.equal(current.level, step.level, `poll ${index + 2}: level`);
    assert.equal(current.phase, step.phase, `poll ${index + 2}: phase`);
    assert.deepEqual(since(device, before), step.commands, `poll ${index + 2}: commands`);
    assert.equal(device.reads, index + 2, `poll ${index + 2}: one read`);
  }

  // The device reflects the controls it was sent: the last poll charged.
  assert.equal(device.state.charging, true);
  assert.equal(device.state.adapter, true);
});

test("policy: the charge band starts at level T-5", async (t) => {
  const device = await startDevice({ level: 55, charging: false, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "charging");
  assert.deepEqual(pairs(device.commands), [["charge", true]]);
});

test("policy: the hold band runs from T-4 to T+2", async (t) => {
  const device = await startDevice({ level: 56, charging: false, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "holding");
  assert.deepEqual(pairs(device.commands), []);

  device.set({ level: 62 });
  const before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "holding");
  assert.deepEqual(since(device, before), []);
});

test("policy: above T+2 the battery sails", async (t) => {
  const device = await startDevice({ level: 63, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "sailing");
  assert.deepEqual(pairs(device.commands), [
    ["charge", false],
    ["adapter", false],
  ]);
});

test("policy: sticky sailing holds until the level reaches the target", async (t) => {
  const device = await startDevice({ level: 70, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "sailing");

  // 65 is inside T+2 of the target but sailing sticks while L > T.
  device.set({ level: 65 });
  let before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "sailing");
  assert.deepEqual(since(device, before), []);

  // L = T is no longer sailing: the band rule takes over and holds.
  device.set({ level: 60 });
  before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "holding");
  assert.deepEqual(since(device, before), [["adapter", true]]);
});

test("policy: sticky charging holds until the level reaches the target", async (t) => {
  const device = await startDevice({ level: 50, charging: false, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "charging");
  assert.deepEqual(pairs(device.commands), [["charge", true]]);

  // 58 is above T-5 but charging sticks while L < T.
  device.set({ level: 58 });
  let before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "charging");
  assert.deepEqual(since(device, before), []);

  // L = T ends the charge: the band rule holds.
  device.set({ level: 60 });
  before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "holding");
  assert.deepEqual(since(device, before), [["charge", false]]);
});

test("policy: mode hold with a new target applies the band at once", async (t) => {
  const device = await startDevice({ level: 64, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "sailing"); // 64 > 62
  const readsBefore = device.reads;
  const before = device.commands.length;

  const reply = await client.request("mode", { mode: "hold", target: 70 });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { mode: "hold", target: 70 });

  // The follow-up pass ran before the reply: 64 <= 70 - 5, so charge.
  const after = await status(client);
  assert.equal(after.phase, "charging");
  assert.equal(after.target, 70);
  assert.equal(device.reads, readsBefore, "no extra poll");
  assert.deepEqual(since(device, before), [
    ["charge", true],
    ["adapter", true],
  ]);

  // A same-mode target change has no mode event; only the phase changed.
  const events = readEvents(daemon.stateDir);
  assert.equal(events.filter((event) => event.type === "mode").length, 0);
  assert.deepEqual(
    events.slice(-1).map((event) => [event.type, event.phase, event.prev]),
    [["phase", "charging", "sailing"]],
  );
});

test("policy: a mode change logs a mode event and writes state.json", async (t) => {
  const device = await startDevice({ level: 60, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "holding");
  const reply = await client.request("mode", { mode: "full" });
  assert.deepEqual(reply.result, { mode: "full", target: 60 });

  const events = readEvents(daemon.stateDir);
  assert.deepEqual(
    events.slice(-2).map((event) => [event.type, event.mode ?? event.phase, event.prev]),
    [
      ["mode", "full", "hold"],
      ["phase", "charging", "holding"],
    ],
  );

  const saved = readJson(join(daemon.stateDir, "state.json"));
  assert.equal(saved.mode, "full");
  assert.equal(saved.prevMode, "hold");
  assert.equal(saved.target, 60);
});

test("policy: full charges to 100 then holds there", async (t) => {
  const device = await startDevice({ level: 95, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "sailing"); // hold band, 95 > 62
  const beforeMode = device.commands.length;
  const reply = await client.request("mode", { mode: "full" });
  assert.equal(reply.ok, true);
  assert.equal((await status(client)).phase, "charging");
  // §8.5: the new mode's commands are sent before the reply.
  assert.deepEqual(since(device, beforeMode), [
    ["charge", true],
    ["adapter", true],
  ]);

  device.set({ level: 96 });
  let before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "charging");
  assert.deepEqual(since(device, before), []);

  device.set({ level: 100 });
  before = device.commands.length;
  await advance(client, POLL_MS);
  const top = await status(client);
  assert.equal(top.phase, "holding");
  assert.deepEqual(since(device, before), [["charge", false]]);
  assert.equal(device.state.adapter, true);

  // It stays holding at 100: no repeated commands.
  before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "holding");
  assert.deepEqual(since(device, before), []);
});

test("policy: unplug after 100 returns to the previous mode", async (t) => {
  const device = await startDevice({ level: 100, charging: false, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await client.request("mode", { mode: "full" })).ok, true);
  assert.equal((await status(client)).phase, "holding");
  assert.equal(readJson(join(daemon.stateDir, "state.json")).mode, "full");

  device.set({ plugged: false });
  await advance(client, POLL_MS);
  const unplugged = await status(client);
  assert.equal(unplugged.mode, "hold");
  assert.equal(unplugged.phase, "on-battery");

  const events = readEvents(daemon.stateDir);
  assert.deepEqual(
    events.slice(-2).map((event) => [event.type, event.mode ?? event.phase, event.prev]),
    [
      ["mode", "hold", "full"],
      ["phase", "on-battery", "holding"],
    ],
  );

  const saved = readJson(join(daemon.stateDir, "state.json"));
  assert.equal(saved.mode, "hold");
  assert.equal(saved.prevMode, "hold");
});

test("policy: unplug before 100 keeps full", async (t) => {
  const device = await startDevice({ level: 80, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await client.request("mode", { mode: "full" })).ok, true);
  assert.equal((await status(client)).phase, "charging");

  device.set({ plugged: false });
  await advance(client, POLL_MS);
  const unplugged = await status(client);
  assert.equal(unplugged.mode, "full");
  assert.equal(unplugged.phase, "on-battery");

  // Plugged in again: full carries on charging.
  device.set({ plugged: true });
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "charging");
  assert.equal((await status(client)).mode, "full");
});

test("policy: pause sends the differing controls once and then nothing", async (t) => {
  const device = await startDevice({ level: 60, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  // The startup hold pass turns charging off; the adapter is already on.
  assert.equal((await status(client)).phase, "holding");
  assert.deepEqual(pairs(device.commands), [["charge", false]]);

  const before = device.commands.length;
  assert.equal((await client.request("mode", { mode: "pause" })).ok, true);
  assert.equal((await status(client)).phase, "paused");
  assert.deepEqual(since(device, before), [["charge", true]]);

  // Even when the device changes both controls, pause sends nothing more.
  device.set({ charging: false, adapter: false });
  const settled = device.commands.length;
  const readsBefore = device.reads;
  await advance(client, 60_000);
  const paused = await status(client);
  assert.equal(paused.phase, "paused");
  assert.equal(device.commands.length, settled, "no commands while paused");
  assert.equal(device.reads, readsBefore + 30, "60 s of clock is 30 polls");

  // Leaving pause and sailing again: re-entering pause then sends both.
  assert.equal((await client.request("mode", { mode: "hold" })).ok, true);
  assert.equal((await status(client)).phase, "holding");
  device.set({ level: 70 });
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "sailing");

  const beforePause = device.commands.length;
  assert.equal((await client.request("mode", { mode: "pause" })).ok, true);
  assert.equal((await status(client)).phase, "paused");
  assert.deepEqual(since(device, beforePause), [
    ["charge", true],
    ["adapter", true],
  ]);
});

test("policy: the heat guard starts at 40.0 C and holds at 38", async (t) => {
  const device = await startDevice({ level: 60, tempC: 40, charging: true, adapter: false });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const hot = await status(client);
  assert.equal(hot.phase, "heat-hold");
  assert.equal(hot.tempC, 40);
  assert.deepEqual(pairs(device.commands), [
    ["charge", false],
    ["adapter", true],
  ]);

  device.set({ tempC: 38 });
  const before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "heat-hold");
  assert.deepEqual(since(device, before), []);
});

test("policy: the heat guard leaves at 37.0 C without touching the band memory", async (t) => {
  const device = await startDevice({ level: 70, tempC: 30, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "sailing"); // band memory: sail

  device.set({ tempC: 40 });
  let before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "heat-hold");
  assert.deepEqual(since(device, before), [["adapter", true]]);

  // 61 would be a hold from a fresh memory; sailing sticks because the heat
  // guard left the previous action (sail) alone.
  device.set({ tempC: 37, level: 61 });
  before = device.commands.length;
  await advance(client, POLL_MS);
  assert.equal((await status(client)).phase, "sailing");
  assert.deepEqual(since(device, before), [["adapter", false]]);
});

test("policy: an unplugged battery is on-battery with no commands", async (t) => {
  const device = await startDevice({ level: 50, plugged: false, charging: false, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "on-battery");
  for (let poll = 0; poll < 3; poll++) await advance(client, POLL_MS);
  const current = await status(client);
  assert.equal(current.phase, "on-battery");
  assert.equal(current.plugged, false);
  assert.deepEqual(pairs(device.commands), []);
});

test("policy: a steady hold sends no commands for 120 s of clock", async (t) => {
  const device = await startDevice({ level: 60, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "holding");
  const settled = device.commands.length;
  const readsBefore = device.reads;
  await advance(client, 120_000);
  assert.equal((await status(client)).phase, "holding");
  assert.equal(device.commands.length, settled);
  assert.equal(device.reads, readsBefore + 60);
});

test("policy: an empty battery at level 0 is in the charge band", async (t) => {
  const device = await startDevice({ level: 0, raw: 0, charging: false, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const current = await status(client);
  assert.equal(current.level, 0);
  assert.equal(current.phase, "charging");
  assert.deepEqual(pairs(device.commands), [["charge", true]]);
});

test("policy: the policy uses level, never raw", async (t) => {
  const device = await startDevice({ level: 60, raw: 40, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const current = await status(client);
  assert.equal(current.level, 60);
  assert.equal(current.phase, "holding");
  // raw 40 would be in the charge band; level 60 holds and never charges.
  assert.deepEqual(pairs(device.commands), [["charge", false]]);
  assert.equal(device.commands.some((command) => command.op === "charge" && command.on === true), false);
});
