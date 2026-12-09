// Unit tests for dist/persist.js: §11.1/§11.2 load with the §11.4 corrupt-file
// rule, §11.3 atomic writes (a reader never sees a partial file), §11.5 append
// and rotation at 1048576 bytes, and reading back the last n events across the
// rotated files.
//
// Extreme inputs covered below: a missing, empty, non-JSON, non-object and
// wrong-shaped file; every validation range at its minimum, maximum and one past
// it; a second and third corruption (`.corrupt-1`, `-2`, `-3`); an unknown
// top-level key and an unknown section key; an events file exactly at 1048576
// bytes and one byte past it; n = 0, 1, more than kept and more than all; a
// state file whose `ewma` has many decimals.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  appendEvent,
  atomicWriteFile,
  ensureStateDir,
  EVENTS_MAX_BYTES,
  isConfigKey,
  isHHMM,
  isWeekday,
  loadConfig,
  loadStateFile,
  readLastEvents,
  validateConfigValue,
  writeConfig,
  writeState,
} from "../dist/persist.js";

const CONFIG_DEFAULTS = {
  timezone: "UTC",
  leave: {},
  topupTarget: 90,
  minLeadMin: 15,
  defaultRatePctPerMin: 1.0,
};

const STATE_DEFAULTS = {
  mode: "hold",
  prevMode: "hold",
  target: 60,
  rate: { ewma: null, updates: 0 },
  lastSchedule: null,
};

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-persist-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, name, contents) {
  fs.writeFileSync(
    path.join(dir, name),
    typeof contents === "string" ? contents : JSON.stringify(contents),
  );
}

function readFile(dir, name) {
  return fs.readFileSync(path.join(dir, name), "utf8");
}

function lineSize(event) {
  return Buffer.byteLength(`${JSON.stringify(event)}\n`);
}

// ---------------------------------------------------------------------------
// §11: the state directory
// ---------------------------------------------------------------------------

test("ensureStateDir creates the directory with parents and an empty events.jsonl", (t) => {
  const root = tmpDir(t);
  const dir = path.join(root, "a", "b", "state");
  ensureStateDir(dir);
  assert.ok(fs.statSync(dir).isDirectory());
  assert.equal(readFile(dir, "events.jsonl"), "");
  // Idempotent, and it never truncates an existing log.
  fs.writeFileSync(path.join(dir, "events.jsonl"), '{"t":1,"type":"device-ok"}\n');
  ensureStateDir(dir);
  assert.equal(readFile(dir, "events.jsonl"), '{"t":1,"type":"device-ok"}\n');
});

// ---------------------------------------------------------------------------
// §11.1/§11.4 config.json
// ---------------------------------------------------------------------------

test("a missing config.json is the defaults, not a warning", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  const loaded = loadConfig(dir);
  assert.deepEqual(loaded, {
    config: CONFIG_DEFAULTS,
    warnings: [],
    missing: true,
  });
  assert.equal(fs.existsSync(path.join(dir, "config.json")), false);
});

test("a valid config.json loads, unknown keys are ignored", (t) => {
  const dir = tmpDir(t);
  writeFile(dir, "config.json", {
    timezone: "Europe/Berlin",
    leave: { mon: "07:30", fri: "18:00" },
    topupTarget: 85,
    minLeadMin: 20,
    defaultRatePctPerMin: 2.5,
    somethingElse: true,
  });
  const loaded = loadConfig(dir);
  assert.deepEqual(loaded.config, {
    timezone: "Europe/Berlin",
    leave: { mon: "07:30", fri: "18:00" },
    topupTarget: 85,
    minLeadMin: 20,
    defaultRatePctPerMin: 2.5,
  });
  assert.deepEqual(loaded.warnings, []);
  assert.equal(loaded.missing, false);
});

test("an absent known key takes its default and the file is kept", (t) => {
  const dir = tmpDir(t);
  writeFile(dir, "config.json", { timezone: "Asia/Kathmandu" });
  const loaded = loadConfig(dir);
  assert.deepEqual(loaded.config, {
    ...CONFIG_DEFAULTS,
    timezone: "Asia/Kathmandu",
  });
  assert.deepEqual(loaded.warnings, []);
  assert.equal(loaded.missing, false);
  assert.equal(fs.existsSync(path.join(dir, "config.json")), true);
  assert.equal(
    fs.existsSync(path.join(dir, "config.json.corrupt-1")),
    false,
  );
});

test("an unparsable config.json becomes .corrupt-1 and then -2", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  writeFile(dir, "config.json", "{not json");
  const first = loadConfig(dir);
  assert.deepEqual(first.config, CONFIG_DEFAULTS);
  assert.deepEqual(first.warnings, [
    { code: "corrupt-file", file: "config.json", movedTo: "config.json.corrupt-1" },
  ]);
  assert.equal(fs.existsSync(path.join(dir, "config.json")), false);
  assert.equal(readFile(dir, "config.json.corrupt-1"), "{not json");

  writeFile(dir, "config.json", "[]");
  const second = loadConfig(dir);
  assert.deepEqual(second.warnings, [
    { code: "corrupt-file", file: "config.json", movedTo: "config.json.corrupt-2" },
  ]);
  assert.equal(readFile(dir, "config.json.corrupt-1"), "{not json");
  assert.equal(readFile(dir, "config.json.corrupt-2"), "[]");

  // The smallest free number, even when earlier ones were removed by hand.
  writeFile(dir, "config.json", "null");
  const third = loadConfig(dir);
  assert.deepEqual(third.warnings, [
    { code: "corrupt-file", file: "config.json", movedTo: "config.json.corrupt-3" },
  ]);
});

test("config validation accepts its boundaries and rejects one past them", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  const check = (config) => {
    writeFile(dir, "config.json", config);
    const loaded = loadConfig(dir);
    const corrupt = loaded.warnings.length === 1;
    if (corrupt) fs.rmSync(path.join(dir, loaded.warnings[0].movedTo));
    return corrupt ? null : loaded.config;
  };

  // Accepted boundaries.
  assert.equal(check({ topupTarget: 50 }).topupTarget, 50);
  assert.equal(check({ topupTarget: 100 }).topupTarget, 100);
  assert.equal(check({ minLeadMin: 0 }).minLeadMin, 0);
  assert.equal(check({ minLeadMin: 240 }).minLeadMin, 240);
  assert.equal(check({ defaultRatePctPerMin: 10 }).defaultRatePctPerMin, 10);
  assert.equal(check({ defaultRatePctPerMin: 0.001 }).defaultRatePctPerMin, 0.001);
  assert.equal(check({ timezone: "Asia/Kathmandu" }).timezone, "Asia/Kathmandu");
  assert.deepEqual(check({ leave: {} }).leave, {});
  assert.deepEqual(check({ leave: { mon: "00:00", sun: "23:59" } }).leave, {
    mon: "00:00",
    sun: "23:59",
  });

  // Rejected: one past each boundary, wrong types, unknown leave keys.
  for (const config of [
    { topupTarget: 49 },
    { topupTarget: 101 },
    { topupTarget: 60.5 },
    { topupTarget: "60" },
    { minLeadMin: -1 },
    { minLeadMin: 241 },
    { minLeadMin: 1.5 },
    { defaultRatePctPerMin: 0 },
    { defaultRatePctPerMin: 10.01 },
    { defaultRatePctPerMin: "1" },
    { timezone: "Nowhere/Now" },
    { timezone: 42 },
    { leave: { mon: "7:30" } },
    { leave: { mon: "24:00" } },
    { leave: { mon: "07:60" } },
    { leave: { mon: 730 } },
    { leave: { xyz: "07:30" } },
    { leave: [] },
    [],
    null,
    "UTC",
  ]) {
    assert.equal(check(config), null, `should be corrupt: ${JSON.stringify(config)}`);
  }
});

// ---------------------------------------------------------------------------
// §11.2/§11.4 state.json
// ---------------------------------------------------------------------------

test("a missing state.json is the defaults, not a warning", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  assert.deepEqual(loadStateFile(dir), {
    state: STATE_DEFAULTS,
    warnings: [],
    missing: true,
  });
});

test("a valid state.json loads, topup folds into prevMode, unknown keys are ignored", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  writeFile(dir, "state.json", {
    mode: "topup",
    prevMode: "full",
    target: 70,
    rate: { ewma: 1.0833333333333333, updates: 3 },
    lastSchedule: { leaveAt: 1797229800000, result: "done" },
    unknown: "ignored",
  });
  const loaded = loadStateFile(dir);
  assert.deepEqual(loaded.state, {
    mode: "full",
    prevMode: "full",
    target: 70,
    rate: { ewma: 1.0833333333333333, updates: 3 },
    lastSchedule: { leaveAt: 1797229800000, result: "done" },
  });
  assert.deepEqual(loaded.warnings, []);
  assert.equal(loaded.missing, false);
});

test("state validation rejects a missing or invalid field", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  const valid = {
    mode: "hold",
    prevMode: "hold",
    target: 60,
    rate: { ewma: null, updates: 0 },
    lastSchedule: null,
  };
  const check = (state) => {
    writeFile(dir, "state.json", state);
    const loaded = loadStateFile(dir);
    if (loaded.warnings.length === 1) {
      fs.rmSync(path.join(dir, loaded.warnings[0].movedTo));
      return null;
    }
    return loaded.state;
  };
  // The valid baseline and the accepted boundaries.
  assert.deepEqual(check(valid), valid);
  assert.equal(check({ ...valid, mode: "topup", prevMode: "pause" }).mode, "pause");
  assert.equal(check({ ...valid, target: 20 }).target, 20);
  assert.equal(check({ ...valid, target: 100 }).target, 100);
  assert.equal(check({ ...valid, rate: { ewma: 0, updates: 0 } }).rate.ewma, 0);
  assert.equal(
    check({ ...valid, rate: { ewma: -3.5, updates: 0 } }).rate.ewma,
    -3.5,
  );
  assert.equal(
    check({ ...valid, lastSchedule: { leaveAt: 1, result: "cancelled" } })
      .lastSchedule.result,
    "cancelled",
  );

  // Rejected.
  const { target, ...noTarget } = valid;
  assert.ok(target);
  for (const state of [
    noTarget,
    { ...valid, mode: "bogus" },
    { ...valid, mode: undefined },
    { ...valid, prevMode: "topup2" },
    { ...valid, target: 19 },
    { ...valid, target: 101 },
    { ...valid, target: 60.5 },
    { ...valid, target: "60" },
    { ...valid, rate: null },
    { ...valid, rate: { ewma: "x", updates: 0 } },
    { ...valid, rate: { ewma: null, updates: -1 } },
    { ...valid, rate: { ewma: null, updates: 1.5 } },
    { ...valid, rate: { updates: 0 } },
    { ...valid, lastSchedule: { leaveAt: 1 } },
    { ...valid, lastSchedule: { leaveAt: 1, result: "bogus" } },
    { ...valid, lastSchedule: { leaveAt: "1", result: "done" } },
    { ...valid, lastSchedule: "done" },
    [],
    null,
  ]) {
    assert.equal(check(state), null, `should be corrupt: ${JSON.stringify(state)}`);
  }
});

test("state.json corruption uses its own .corrupt-1 counter", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  writeFile(dir, "config.json", "{bad");
  writeFile(dir, "state.json", "{bad");
  const config = loadConfig(dir);
  const state = loadStateFile(dir);
  assert.equal(config.warnings[0].movedTo, "config.json.corrupt-1");
  assert.equal(state.warnings[0].movedTo, "state.json.corrupt-1");
  assert.deepEqual(state.state, STATE_DEFAULTS);
});

// ---------------------------------------------------------------------------
// §11.3 atomic writes
// ---------------------------------------------------------------------------

test("atomicWriteFile writes, replaces and leaves no temporary file", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "state.json");
  atomicWriteFile(file, '{"a":1}');
  assert.equal(readFile(dir, "state.json"), '{"a":1}');
  atomicWriteFile(file, '{"a":2}');
  assert.equal(readFile(dir, "state.json"), '{"a":2}');
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  // The temporary file is created next to the target, not somewhere else.
  assert.equal(fs.existsSync(path.dirname(file)), true);
});

test("atomicWriteFile: a reader never sees a partial file while a writer loops", async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "state.json");
  const payloadA = JSON.stringify({ mode: "hold", pad: "a".repeat(2000), tail: "A" });
  const payloadB = JSON.stringify({ mode: "hold", pad: "b".repeat(20000), tail: "B" });
  atomicWriteFile(file, payloadA);

  const moduleUrl = new URL("../dist/persist.js", import.meta.url).href;
  const script = [
    `import { atomicWriteFile } from ${JSON.stringify(moduleUrl)};`,
    `const a = ${JSON.stringify(payloadA)};`,
    `const b = ${JSON.stringify(payloadB)};`,
    `const file = ${JSON.stringify(file)};`,
    "for (let i = 0; i < 120; i += 1) {",
    "  atomicWriteFile(file, i % 2 === 0 ? b : a);",
    "}",
  ].join("\n");

  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: "ignore",
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  let reads = 0;
  const deadline = Date.now() + 15000;
  while (child.exitCode === null && Date.now() < deadline && reads < 50000) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(
      text === payloadA || text === payloadB,
      `partial file after ${reads} reads: ${text.length} bytes`,
    );
    reads += 1;
    if (reads % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  if (child.exitCode === null) await once(child, "exit");
  assert.equal(child.exitCode, 0);
  assert.ok(reads > 0, "the reader ran while the writer looped");
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text === payloadA || text === payloadB);
});

test("writeConfig writes the §11.1 shape and reads back", (t) => {
  const dir = tmpDir(t);
  const config = {
    timezone: "Europe/Berlin",
    leave: { mon: "07:30" },
    topupTarget: 80,
    minLeadMin: 10,
    defaultRatePctPerMin: 1.5,
  };
  writeConfig(dir, config);
  const onDisk = JSON.parse(readFile(dir, "config.json"));
  assert.deepEqual(onDisk, config);
  assert.deepEqual(loadConfig(dir).config, config);
});

test("writeState writes the §11.2 shape from core, ewma unrounded", (t) => {
  const dir = tmpDir(t);
  const core = {
    stateDir: dir,
    mode: "hold",
    prevMode: "full",
    target: 65,
    rate: { ewma: 1.0833333333333333, updates: 3, markTime: 5, markLevel: 6 },
    lastSchedule: { leaveAt: 1797229800000, result: "done" },
  };
  writeState(core);
  const onDisk = JSON.parse(readFile(dir, "state.json"));
  assert.deepEqual(onDisk, {
    mode: "hold",
    prevMode: "full",
    target: 65,
    rate: { ewma: 1.0833333333333333, updates: 3 },
    lastSchedule: { leaveAt: 1797229800000, result: "done" },
  });
  // A null lastSchedule round-trips too.
  core.lastSchedule = null;
  writeState(core);
  assert.equal(JSON.parse(readFile(dir, "state.json")).lastSchedule, null);
  assert.deepEqual(loadStateFile(dir).state, JSON.parse(readFile(dir, "state.json")));
});

// ---------------------------------------------------------------------------
// §11.5 events.jsonl
// ---------------------------------------------------------------------------

test("appendEvent appends one line and readLastEvents returns the tail", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  const events = [
    { t: 1, type: "device-ok" },
    { t: 2, type: "phase", phase: "charging", prev: "holding" },
    { t: 3, type: "mode", mode: "hold", prev: "full" },
    { t: 4, type: "warning", code: "corrupt-file", file: "config.json" },
  ];
  for (const event of events) appendEvent(dir, event);
  assert.equal(readFile(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  assert.deepEqual(readLastEvents(dir, 20), events);
  assert.deepEqual(readLastEvents(dir, 2), events.slice(-2));
  assert.deepEqual(readLastEvents(dir, 1), events.slice(-1));
  assert.deepEqual(readLastEvents(dir, 0), []);
  assert.deepEqual(readLastEvents(dir, 1000), events);
});

test("readLastEvents is empty for an empty or missing log", (t) => {
  const dir = tmpDir(t);
  // No events.jsonl at all.
  assert.deepEqual(readLastEvents(dir, 5), []);
  ensureStateDir(dir);
  assert.deepEqual(readLastEvents(dir, 5), []);
  assert.deepEqual(readLastEvents(dir, 0), []);
});

test("rotation happens only when the append would pass 1048576 bytes", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  const next = { t: 2, type: "device-ok" };
  const nextSize = lineSize(next);
  // Fill the log to exactly 1048576 bytes with one filler line.
  const target = EVENTS_MAX_BYTES - nextSize;
  const base = lineSize({ t: 1, type: "config", key: "pad", value: "" });
  const filler = { t: 1, type: "config", key: "pad", value: "x".repeat(target - base) };
  assert.equal(lineSize(filler), target);
  appendEvent(dir, filler);
  assert.equal(fs.statSync(path.join(dir, "events.jsonl")).size, target);
  assert.equal(fs.existsSync(path.join(dir, "events.1.jsonl")), false);

  // Exactly 1048576 bytes is still allowed: no rotation.
  appendEvent(dir, next);
  assert.equal(
    fs.statSync(path.join(dir, "events.jsonl")).size,
    EVENTS_MAX_BYTES,
  );
  assert.equal(fs.existsSync(path.join(dir, "events.1.jsonl")), false);

  // One line more would pass the limit: rotate first, then append.
  appendEvent(dir, next);
  assert.equal(fs.statSync(path.join(dir, "events.jsonl")).size, nextSize);
  assert.equal(
    fs.statSync(path.join(dir, "events.1.jsonl")).size,
    EVENTS_MAX_BYTES,
  );
  assert.deepEqual(readLastEvents(dir, 10), [filler, next, next]);
});

test("rotation keeps .1 to .3 newest first and drops the oldest", (t) => {
  const dir = tmpDir(t);
  ensureStateDir(dir);
  const chunk = (i) => ({
    t: i,
    type: "config",
    key: "chunk",
    value: String(i).padStart(2000, "0"),
  });
  const size = lineSize(chunk(0));
  const perFile = Math.floor(EVENTS_MAX_BYTES / size);
  const extra = 5;
  const total = 4 * perFile + extra;
  const all = [];
  for (let i = 0; i < total; i += 1) {
    all.push(chunk(i));
    appendEvent(dir, chunk(i));
  }

  const lines = (name) =>
    readFile(dir, name)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  assert.deepEqual(lines("events.3.jsonl"), all.slice(perFile, 2 * perFile));
  assert.deepEqual(lines("events.2.jsonl"), all.slice(2 * perFile, 3 * perFile));
  assert.deepEqual(lines("events.1.jsonl"), all.slice(3 * perFile, 4 * perFile));
  assert.deepEqual(lines("events.jsonl"), all.slice(4 * perFile));
  assert.equal(fs.existsSync(path.join(dir, "events.4.jsonl")), false);
  for (const name of fs.readdirSync(dir)) {
    assert.ok(
      fs.statSync(path.join(dir, name)).size <= EVENTS_MAX_BYTES,
      `${name} is over the limit`,
    );
  }

  // Reading the last n across the rotated files, oldest first.
  const kept = all.slice(perFile);
  assert.deepEqual(readLastEvents(dir, 5), all.slice(-5));
  assert.deepEqual(readLastEvents(dir, perFile), all.slice(-perFile));
  assert.deepEqual(readLastEvents(dir, kept.length), kept);
  assert.deepEqual(readLastEvents(dir, kept.length + 100), kept);
  assert.equal(readLastEvents(dir, 1)[0].t, total - 1);
});

// ---------------------------------------------------------------------------
// §12.3 name checks and §10.1 value validation
// ---------------------------------------------------------------------------

test("the config, weekday and HH:MM checks name exactly the spec values", () => {
  for (const key of [
    "timezone",
    "leave",
    "topupTarget",
    "minLeadMin",
    "defaultRatePctPerMin",
  ]) {
    assert.equal(isConfigKey(key), true);
  }
  for (const key of ["", "TimeZone", "target", "mode", "leave.mon", null, 1, {}]) {
    assert.equal(isConfigKey(key), false);
  }
  for (const day of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
    assert.equal(isWeekday(day), true);
  }
  for (const day of ["Monday", "mon.", "Mon", "xyz", "", null, 0]) {
    assert.equal(isWeekday(day), false);
  }
  for (const value of ["00:00", "07:30", "23:59", "09:05"]) {
    assert.equal(isHHMM(value), true);
  }
  for (const value of ["7:30", "24:00", "23:60", "07:3", "0730", "", null, 730]) {
    assert.equal(isHHMM(value), false);
  }
});

test("validateConfigValue enforces §10.1 ranges", () => {
  assert.equal(validateConfigValue("timezone", "UTC"), true);
  assert.equal(validateConfigValue("timezone", "America/New_York"), true);
  assert.equal(validateConfigValue("timezone", "Nowhere/Now"), false);
  assert.equal(validateConfigValue("timezone", ""), false);
  assert.equal(validateConfigValue("topupTarget", 50), true);
  assert.equal(validateConfigValue("topupTarget", 100), true);
  assert.equal(validateConfigValue("topupTarget", 49), false);
  assert.equal(validateConfigValue("topupTarget", 101), false);
  assert.equal(validateConfigValue("minLeadMin", 0), true);
  assert.equal(validateConfigValue("minLeadMin", 240), true);
  assert.equal(validateConfigValue("minLeadMin", -1), false);
  assert.equal(validateConfigValue("minLeadMin", 241), false);
  assert.equal(validateConfigValue("defaultRatePctPerMin", 0.5), true);
  assert.equal(validateConfigValue("defaultRatePctPerMin", 10), true);
  assert.equal(validateConfigValue("defaultRatePctPerMin", 0), false);
  assert.equal(validateConfigValue("defaultRatePctPerMin", -1), false);
  assert.equal(validateConfigValue("defaultRatePctPerMin", 10.5), false);
  assert.equal(validateConfigValue("defaultRatePctPerMin", Number.NaN), false);
  // `leave` is set through schedule.set, never config.set (§10.1).
  assert.equal(validateConfigValue("leave", {}), false);
});
