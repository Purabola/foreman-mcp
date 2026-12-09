// On-disk config, state, events and their atomicity (SPEC §11).
//
// Everything here is done through the daemon's socket, the state directory and
// kill -9; nothing imports the workspace.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { advance, connect, readEvents, readJson, status } from "../lib/client.mjs";
import { sleep, T0, tmpDir } from "../lib/env.mjs";

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const MODES = ["hold", "full", "topup", "pause"];
const RESULTS = ["done", "skipped", "missed", "cancelled"];
const ROTATE_BYTES = 1048576;

const DEFAULT_CONFIG = { timezone: "UTC", leave: {}, topupTarget: 90, minLeadMin: 15, defaultRatePctPerMin: 1.0 };
const DEFAULT_STATE = { mode: "hold", prevMode: "hold", target: 60, rate: { ewma: null, updates: 0 }, lastSchedule: null };

// Europe/Berlin, monday 2026-12-14 07:30 (SPEC §10.2 table).
const MON_LEAVE = 1797229800000;

function lead(level, { target = 90, minLead = 15, rate = 1.0 } = {}) {
  return level >= target ? minLead : Math.max(minLead, Math.ceil((target - level) / rate));
}

// SPEC §11.4 / §11.2 validation, used after every kill of the atomic-write loop.
function assertValidConfig(config, where) {
  assert.equal(typeof config, "object", `${where}: config.json is not an object`);
  assert.notEqual(config, null, `${where}: config.json is null`);
  assert.equal(typeof config.timezone, "string", `${where}: timezone`);
  assert.doesNotThrow(() => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone }), `${where}: timezone is not an IANA zone`);
  assert.equal(typeof config.leave, "object", `${where}: leave`);
  for (const [day, clock] of Object.entries(config.leave)) {
    assert.ok(DAYS.includes(day), `${where}: leave has the key ${day}`);
    assert.match(clock, /^([01]\d|2[0-3]):[0-5]\d$/, `${where}: leave.${day} is not HH:MM`);
  }
  assert.ok(Number.isInteger(config.topupTarget) && config.topupTarget >= 50 && config.topupTarget <= 100, `${where}: topupTarget ${config.topupTarget}`);
  assert.ok(Number.isInteger(config.minLeadMin) && config.minLeadMin >= 0 && config.minLeadMin <= 240, `${where}: minLeadMin ${config.minLeadMin}`);
  assert.ok(
    typeof config.defaultRatePctPerMin === "number" && config.defaultRatePctPerMin > 0 && config.defaultRatePctPerMin <= 10,
    `${where}: defaultRatePctPerMin ${config.defaultRatePctPerMin}`,
  );
}

function assertValidState(state, where) {
  assert.equal(typeof state, "object", `${where}: state.json is not an object`);
  assert.notEqual(state, null, `${where}: state.json is null`);
  assert.ok(MODES.includes(state.mode), `${where}: mode ${state.mode}`);
  assert.ok(MODES.includes(state.prevMode), `${where}: prevMode ${state.prevMode}`);
  assert.ok(Number.isInteger(state.target) && state.target >= 20 && state.target <= 100, `${where}: target ${state.target}`);
  assert.equal(typeof state.rate, "object", `${where}: rate`);
  assert.notEqual(state.rate, null, `${where}: rate is null`);
  assert.ok(
    state.rate.ewma === null || (typeof state.rate.ewma === "number" && Number.isFinite(state.rate.ewma)),
    `${where}: rate.ewma ${state.rate.ewma}`,
  );
  assert.ok(Number.isInteger(state.rate.updates) && state.rate.updates >= 0, `${where}: rate.updates ${state.rate.updates}`);
  if (state.lastSchedule !== null) {
    assert.equal(typeof state.lastSchedule, "object", `${where}: lastSchedule`);
    assert.ok(Number.isInteger(state.lastSchedule.leaveAt), `${where}: lastSchedule.leaveAt`);
    assert.ok(RESULTS.includes(state.lastSchedule.result), `${where}: lastSchedule.result ${state.lastSchedule.result}`);
  }
}

const stateFile = (dir) => join(dir, "state.json");
const configFile = (dir) => join(dir, "config.json");
const eventsFile = (dir) => join(dir, "events.jsonl");

// Parsed lines of one events file ([], like readEvents, when it is missing).
function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function writeStateDir(files) {
  const dir = join(tmpDir(), "state");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(join(dir, name), text);
  return dir;
}

test("persistence: config.set writes config.json and logs a config event", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const reply = await client.request("config.set", { key: "topupTarget", value: 85 });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.result, { key: "topupTarget", value: 85 });

  assert.deepEqual(readJson(configFile(daemon.stateDir)), { ...DEFAULT_CONFIG, topupTarget: 85 });
  const events = readEvents(daemon.stateDir);
  assert.deepEqual(events.at(-1), { t: T0, type: "config", key: "topupTarget", value: 85 });

  // The value is in force at once for config.get.
  assert.deepEqual((await client.request("config.get", { key: "topupTarget" })).result, { key: "topupTarget", value: 85 });

  // Only real changes are logged.
  const before = readEvents(daemon.stateDir).length;
  await client.request("config.set", { key: "topupTarget", value: 85 });
  assert.equal(readEvents(daemon.stateDir).length, before);
  await client.request("config.set", { key: "minLeadMin", value: 0 });
  const after = readEvents(daemon.stateDir);
  assert.equal(after.length, before + 1);
  assert.deepEqual(after.at(-1), { t: T0, type: "config", key: "minLeadMin", value: 0 });
  assert.deepEqual(readJson(configFile(daemon.stateDir)), { ...DEFAULT_CONFIG, topupTarget: 85, minLeadMin: 0 });
});

test("persistence: mode, target and rate survive kill -9 and a restart", async (t) => {
  // 1/30 % per poll: three rate updates inside 90 polls, so the ewma drives the lead.
  const device = await startDevice({ level: 50, chargePerRead: 1 / 30 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  let client = await connect(daemon.socket);
  track(t, client);

  await client.request("config.set", { key: "timezone", value: "Europe/Berlin" });
  await client.request("schedule.set", { leave: { mon: "07:30" } });
  await client.request("mode", { mode: "hold", target: 70 });
  await advance(client, 90 * 2000);

  const before = readJson(stateFile(daemon.stateDir));
  assertValidState(before, "before the kill");
  assert.equal(before.mode, "hold");
  assert.equal(before.target, 70);
  assert.ok(before.rate.updates >= 3, `expected at least 3 rate updates, got ${before.rate.updates}`);

  daemon.kill9();
  await daemon.exited;

  const daemon2 = await daemon.restart();
  track(t, daemon2);
  client = await connect(daemon2.socket);
  track(t, client);

  const after = readJson(stateFile(daemon2.stateDir));
  assertValidState(after, "after the restart");
  assert.equal(after.mode, "hold");
  assert.equal(after.target, 70);
  assert.deepEqual(after.rate, before.rate);

  // config.json came back too.
  assert.deepEqual(readJson(configFile(daemon2.stateDir)), { ...DEFAULT_CONFIG, timezone: "Europe/Berlin", leave: { mon: "07:30" } });

  const now = await status(client);
  assert.equal(now.mode, "hold");
  assert.equal(now.target, 70);
  const fromRate = lead(now.level, { rate: after.rate.ewma });
  assert.deepEqual(now.next, { leaveAt: MON_LEAVE, startAt: MON_LEAVE - fromRate * 60000, target: 90 });
});

test("persistence: config.json and state.json survive a kill -9 in the middle of a write burst", async (t) => {
  const device = await startDevice({ level: 60 });
  let daemon = await startDaemon({ device });
  track(t, device, daemon);

  const rounds = 15;
  for (let round = 1; round <= rounds; round++) {
    const client = await connect(daemon.socket);
    // A burst of pipelined sets, then a kill while the daemon is busy with them.
    let burst = "";
    for (let index = 0; index < 8; index++) {
      burst += `${JSON.stringify({ id: index + 1, cmd: "config.set", args: { key: "topupTarget", value: 50 + ((round * 7 + index) % 51) } })}\n`;
    }
    client.raw(burst);
    await sleep(2 + (round % 3));
    daemon.kill9();
    await daemon.exited;
    await client.close();

    assertValidConfig(readJson(configFile(daemon.stateDir)), `round ${round} after the kill`);
    assertValidState(readJson(stateFile(daemon.stateDir)), `round ${round} after the kill`);

    daemon = await daemon.restart();
    track(t, daemon);
  }

  // It starts and works after the last kill.
  const client = await connect(daemon.socket);
  track(t, client);
  const reply = await client.request("config.set", { key: "topupTarget", value: 75 });
  assert.deepEqual(reply.result, { key: "topupTarget", value: 75 });
  assert.equal(readJson(configFile(daemon.stateDir)).topupTarget, 75);
  assert.equal((await status(client)).warnings.length, 0);
  assertValidConfig(readJson(configFile(daemon.stateDir)), "after the loop");
  assertValidState(readJson(stateFile(daemon.stateDir)), "after the loop");
});

// SPEC §11.3: a write goes to a temporary file, is flushed, and is renamed over
// the target, so the target gets a new inode. An in-place writer keeps it.
async function waitForNewInode(file, previous, where) {
  const deadline = Date.now() + 1000;
  let current = fs.statSync(file).ino;
  while (current === previous && Date.now() < deadline) {
    await sleep(10);
    current = fs.statSync(file).ino;
  }
  assert.notEqual(current, previous, `${where}: ${file} kept the inode ${current}, so it was written in place`);
  return current;
}

test("persistence: config.json and state.json are replaced by rename on every write", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  let configInode = fs.statSync(configFile(daemon.stateDir)).ino;
  let stateInode = fs.statSync(stateFile(daemon.stateDir)).ino;

  // A config change writes config.json; a mode change writes state.json.
  const firstSet = await client.request("config.set", { key: "topupTarget", value: 85 });
  assert.equal(firstSet.ok, true, JSON.stringify(firstSet));
  configInode = await waitForNewInode(configFile(daemon.stateDir), configInode, "config.set topupTarget 85");
  const firstMode = await client.request("mode", { mode: "full" });
  assert.equal(firstMode.ok, true, JSON.stringify(firstMode));
  stateInode = await waitForNewInode(stateFile(daemon.stateDir), stateInode, "mode full");
  const firstConfigInode = configInode;
  const firstStateInode = stateInode;

  // Every write replaces the file again, not only the first one.
  const secondSet = await client.request("config.set", { key: "topupTarget", value: 86 });
  assert.equal(secondSet.ok, true, JSON.stringify(secondSet));
  configInode = await waitForNewInode(configFile(daemon.stateDir), configInode, "config.set topupTarget 86");
  const secondMode = await client.request("mode", { mode: "hold" });
  assert.equal(secondMode.ok, true, JSON.stringify(secondMode));
  stateInode = await waitForNewInode(stateFile(daemon.stateDir), stateInode, "mode hold");

  assert.notEqual(configInode, firstConfigInode, "the second config write kept the inode of the first");
  assert.notEqual(stateInode, firstStateInode, "the second state write kept the inode of the first");

  // The writes are the ones that happened: the new values are on disk.
  assert.equal(readJson(configFile(daemon.stateDir)).topupTarget, 86);
  assert.equal(readJson(stateFile(daemon.stateDir)).mode, "hold");
});

test("persistence: a corrupt config.json is moved aside with a warning", async (t) => {
  const garbage = "{ this is not json\n";
  const stateDir = writeStateDir({ "config.json": garbage });
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device, stateDir });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const now = await status(client);
  assert.deepEqual(now.warnings, [{ code: "corrupt-file", file: "config.json", movedTo: "config.json.corrupt-1" }]);
  assert.equal(fs.readFileSync(join(stateDir, "config.json.corrupt-1"), "utf8"), garbage);

  // Defaults are in use, and a fresh config.json is on disk.
  assert.deepEqual((await client.request("config.get")).result, DEFAULT_CONFIG);
  assert.deepEqual(readJson(configFile(stateDir)), DEFAULT_CONFIG);

  const warnings = readEvents(stateDir).filter((event) => event.type === "warning");
  assert.deepEqual(warnings, [{ t: T0, type: "warning", code: "corrupt-file", file: "config.json" }]);
});

test("persistence: a second corruption takes the next suffix, state.json the same", async (t) => {
  const first = "{ first corrupt config\n";
  const second = "\u0000 second corrupt config\n";
  const stateDir = writeStateDir({ "config.json": first });
  const device = await startDevice({ level: 60 });
  track(t, device);

  const daemon1 = await startDaemon({ device, stateDir });
  track(t, daemon1);
  await daemon1.stop();
  assert.equal(fs.readFileSync(join(stateDir, "config.json.corrupt-1"), "utf8"), first);

  fs.writeFileSync(configFile(stateDir), second);
  const daemon2 = await startDaemon({ device, stateDir });
  track(t, daemon2);
  const client2 = await connect(daemon2.socket);
  track(t, client2);
  assert.deepEqual((await status(client2)).warnings, [
    { code: "corrupt-file", file: "config.json", movedTo: "config.json.corrupt-2" },
  ]);
  assert.equal(fs.readFileSync(join(stateDir, "config.json.corrupt-2"), "utf8"), second);
  assert.deepEqual(readJson(configFile(stateDir)), DEFAULT_CONFIG);
  await daemon2.stop();

  const stateGarbage = "{ not a state file either\n";
  fs.writeFileSync(stateFile(stateDir), stateGarbage);
  const daemon3 = await startDaemon({ device, stateDir });
  track(t, daemon3);
  const client3 = await connect(daemon3.socket);
  track(t, client3);

  assert.deepEqual((await status(client3)).warnings, [
    { code: "corrupt-file", file: "state.json", movedTo: "state.json.corrupt-1" },
  ]);
  assert.equal(fs.readFileSync(join(stateDir, "state.json.corrupt-1"), "utf8"), stateGarbage);
  assert.deepEqual(readJson(stateFile(stateDir)), DEFAULT_STATE);
  // One warning event per daemon run: two config corruptions and this state one.
  const warnings3 = readEvents(stateDir).filter((event) => event.type === "warning");
  assert.deepEqual(
    warnings3.map((event) => [event.t, event.type, event.code, event.file]),
    [
      [T0, "warning", "corrupt-file", "config.json"],
      [T0, "warning", "corrupt-file", "config.json"],
      [T0, "warning", "corrupt-file", "state.json"],
    ],
  );
  for (const event of warnings3) assert.deepEqual(Object.keys(event).sort(), ["code", "file", "t", "type"]);
  const now = await status(client3);
  assert.equal(now.mode, "hold");
  assert.equal(now.target, 60);
});

test("persistence: a config.json with only a timezone is kept without a warning", async (t) => {
  const stateDir = writeStateDir({ "config.json": '{"timezone":"UTC"}' });
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device, stateDir });
  track(t, device, daemon);
  let client = await connect(daemon.socket);
  track(t, client);

  const now = await status(client);
  assert.deepEqual(now.warnings, []);
  assert.deepEqual((await client.request("config.get")).result, DEFAULT_CONFIG);
  assert.equal(fs.existsSync(join(stateDir, "config.json.corrupt-1")), false);

  // An unknown top-level key is ignored too.
  await daemon.stop();
  fs.writeFileSync(configFile(stateDir), '{"timezone":"UTC","colour":"red"}');
  const daemon2 = await daemon.restart();
  track(t, daemon2);
  client = await connect(daemon2.socket);
  track(t, client);
  assert.deepEqual((await status(client)).warnings, []);
  assert.deepEqual((await client.request("config.get")).result, DEFAULT_CONFIG);
  assert.equal(fs.existsSync(join(stateDir, "config.json.corrupt-1")), false);
});

test("persistence: a state.json without lastSchedule is corrupt", async (t) => {
  const noSchedule = JSON.stringify({ mode: "hold", prevMode: "hold", target: 60, rate: { ewma: null, updates: 0 } });
  const stateDir = writeStateDir({ "state.json": noSchedule });
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device, stateDir });
  track(t, device, daemon);
  let client = await connect(daemon.socket);
  track(t, client);

  assert.deepEqual((await status(client)).warnings, [
    { code: "corrupt-file", file: "state.json", movedTo: "state.json.corrupt-1" },
  ]);
  assert.equal(fs.readFileSync(join(stateDir, "state.json.corrupt-1"), "utf8"), noSchedule);
  assert.deepEqual(readJson(stateFile(stateDir)), DEFAULT_STATE);
  await daemon.stop();

  // A rate that is not a number makes the whole file corrupt too.
  const badRate = JSON.stringify({
    mode: "hold",
    prevMode: "hold",
    target: 60,
    rate: { ewma: "fast", updates: 0 },
    lastSchedule: null,
  });
  fs.writeFileSync(stateFile(stateDir), badRate);
  const daemon2 = await daemon.restart();
  track(t, daemon2);
  client = await connect(daemon2.socket);
  track(t, client);
  assert.deepEqual((await status(client)).warnings, [
    { code: "corrupt-file", file: "state.json", movedTo: "state.json.corrupt-2" },
  ]);
  assert.equal(fs.readFileSync(join(stateDir, "state.json.corrupt-2"), "utf8"), badRate);
  assert.deepEqual(readJson(stateFile(stateDir)), DEFAULT_STATE);
});

test("persistence: missing files are created and are no warning", async (t) => {
  const stateDir = join(tmpDir(), "state"); // not created
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device, stateDir });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const now = await status(client);
  assert.deepEqual(now.warnings, []);
  assert.deepEqual(readJson(configFile(stateDir)), DEFAULT_CONFIG);
  assert.deepEqual(readJson(stateFile(stateDir)), DEFAULT_STATE);
  const events = readEvents(stateDir);
  assert.ok(events.length >= 1, "events.jsonl has the startup phase event");
  for (const event of events) {
    assert.ok(Number.isInteger(event.t));
    assert.equal(typeof event.type, "string");
  }
});

test("persistence: event lines carry t and exactly the fields of their type", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await client.request("config.set", { key: "topupTarget", value: 85 });
  await client.request("mode", { mode: "full" });

  assert.deepEqual(readEvents(daemon.stateDir), [
    { t: T0, type: "phase", phase: "holding", prev: "starting" },
    { t: T0, type: "config", key: "topupTarget", value: 85 },
    { t: T0, type: "mode", mode: "full", prev: "hold" },
    { t: T0, type: "phase", phase: "charging", prev: "holding" },
  ]);
});

test("persistence: the log rotates at 1 MiB and reads across the rotated files", async (t) => {
  // A fixed-length line, so the pre-filled file lands just under the limit.
  const filler = (index) => `${JSON.stringify({ t: 1797000000000 + index, type: "device-ok" })}\n`;
  const lineBytes = Buffer.byteLength(filler(0));
  const lines = [];
  let bytes = 0;
  while (bytes + lineBytes <= ROTATE_BYTES - 1) {
    lines.push(filler(lines.length));
    bytes += lineBytes;
  }
  const prefill = lines.join("");
  assert.ok(ROTATE_BYTES - bytes <= lineBytes, "one more line would push the file past the limit");

  const old1 = '{"t":1500000000001,"type":"device-ok"}\n';
  const old2 = '{"t":1500000000002,"type":"device-ok"}\n';
  const old3 = '{"t":1500000000003,"type":"device-ok"}\n';
  const stateDir = writeStateDir({
    "events.jsonl": prefill,
    "events.1.jsonl": old1,
    "events.2.jsonl": old2,
    "events.3.jsonl": old3,
  });

  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device, stateDir });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  // The startup phase event could not fit: the log rotated before it was appended.
  assert.equal(fs.readFileSync(join(stateDir, "events.1.jsonl"), "utf8"), prefill);
  assert.equal(fs.readFileSync(join(stateDir, "events.2.jsonl"), "utf8"), old1);
  assert.equal(fs.readFileSync(join(stateDir, "events.3.jsonl"), "utf8"), old2);
  assert.ok(!fs.existsSync(join(stateDir, "events.4.jsonl")), "at most .1 to .3 are kept");
  assert.ok(fs.statSync(eventsFile(stateDir)).size < 4096, "the new events.jsonl is small");

  // A few more events, still fewer than five in the new file.
  await client.request("config.set", { key: "topupTarget", value: 85 });
  await client.request("mode", { mode: "full" });
  const fresh = readEvents(stateDir);
  assert.ok(fresh.length >= 1 && fresh.length < 5, `expected fewer than 5 new events, got ${fresh.length}`);

  const all = [...readLines(join(stateDir, "events.1.jsonl")), ...fresh];
  const reply = await client.request("log", { n: 5 });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result.events, all.slice(-5));
  assert.equal(reply.result.events.length, 5);
  // Oldest first: the first of the five is still the tail of the rotated file.
  assert.deepEqual(reply.result.events[0], JSON.parse(lines.at(-(5 - fresh.length))));
});
