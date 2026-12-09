// The weekly top-up schedule: leave instants and the lead (SPEC §10.2), the
// schedule check (§10.3), jump reconciliation (§10.4) and the top-up itself
// (§10.5). Time is driven only with the test clock; long gaps use clock.jump
// where SPEC allows it.
//
// Expected epochs come from the SPEC §10.2 table or are computed here with the
// §10.2 lead formula from the level and rate the test arranged:
//   lead = max(minLeadMin, ceil((topupTarget - level) / rate))
// Every test below uses a plugged device at 30 °C and the default rate of
// 1.0 %/min unless its setup says otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { advance, connect, jump, readEvents, readJson, status } from "../lib/client.mjs";
import { POLL_MS, T0 } from "../lib/env.mjs";

const BERLIN = "Europe/Berlin";
const NEW_YORK = "America/New_York";

// SPEC §10.2 table: Europe/Berlin, monday 2026-12-14, leave 07:30.
const MON_LEAVE = 1797229800000;

const formatters = new Map();
function parts(zone, epoch) {
  if (!formatters.has(zone)) {
    formatters.set(
      zone,
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
    );
  }
  const out = {};
  for (const part of formatters.get(zone).formatToParts(epoch)) {
    if (part.type !== "literal") out[part.type] = part.value;
  }
  return { y: Number(out.year), mo: Number(out.month), d: Number(out.day), h: Number(out.hour), mi: Number(out.minute) };
}

function readAs(zone, epoch) {
  const p = parts(zone, epoch);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")} ${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
}

// The instant whose local reading in `zone` is the given wall clock. Only used
// for unambiguous wall times (noon), so two offset steps are enough.
function zoned(zone, y, mo, d, h, mi) {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (epoch) => {
    const p = parts(zone, epoch);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - epoch;
  };
  let instant = wall - offsetAt(wall);
  instant = wall - offsetAt(instant);
  return instant;
}

// SPEC §10.2 lead in minutes.
function lead(level, { target = 90, minLead = 15, rate = 1.0 } = {}) {
  return level >= target ? minLead : Math.max(minLead, Math.ceil((target - level) / rate));
}

async function setSchedule(client, { timezone = BERLIN, leave = { mon: "07:30" } } = {}) {
  const zoneReply = await client.request("config.set", { key: "timezone", value: timezone });
  assert.equal(zoneReply.ok, true, `config.set timezone: ${JSON.stringify(zoneReply)}`);
  const leaveReply = await client.request("schedule.set", { leave });
  assert.equal(leaveReply.ok, true, `schedule.set: ${JSON.stringify(leaveReply)}`);
  return leaveReply.result;
}

// The last events of the file, for messages.
function tail(events, n = 6) {
  return JSON.stringify(events.slice(-n));
}

test("schedule: status.next uses the leave instant and lead of the spec table", async (t) => {
  const device = await startDevice({ level: 50 });
  const daemon = await startDaemon({ device }); // T0, a Sunday
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);

  // Europe/Berlin mon 07:30: leave 1797229800000, level 50, rate 1.0 -> lead 40.
  const at50 = await status(client);
  assert.equal(at50.level, 50);
  assert.deepEqual(at50.next, { leaveAt: MON_LEAVE, startAt: MON_LEAVE - 40 * 60000, target: 90 });

  // level 88 is below topupTarget, so the lead falls back to minLeadMin (15).
  device.set({ level: 88 });
  await advance(client, POLL_MS);
  const at88 = await status(client);
  assert.equal(at88.level, 88);
  assert.deepEqual(at88.next, { leaveAt: MON_LEAVE, startAt: MON_LEAVE - 15 * 60000, target: 90 });

  // The same numbers through schedule.get.
  const schedule = await client.request("schedule.get");
  assert.equal(schedule.ok, true);
  assert.deepEqual(schedule.result.next, at88.next);
  assert.deepEqual(schedule.result.leave, { mon: "07:30" });

  // An empty leave makes next null.
  await client.request("schedule.set", { leave: { mon: null } });
  assert.equal((await status(client)).next, null);
});

test("schedule: minLeadMin from config.set moves startAt, starting at level 0 lead", async (t) => {
  const device = await startDevice({ level: 50 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  assert.equal((await status(client)).next.startAt, MON_LEAVE - 40 * 60000);

  // 60 minutes is bigger than the 40 the rate asks for, so the minimum wins.
  const raised = await client.request("config.set", { key: "minLeadMin", value: 60 });
  assert.deepEqual(raised.result, { key: "minLeadMin", value: 60 });
  assert.equal((await status(client)).next.startAt, MON_LEAVE - 60 * 60000);

  // 0 is the low end of the range: with the level at topupTarget the start is the leave.
  await client.request("config.set", { key: "minLeadMin", value: 0 });
  device.set({ level: 90 });
  await advance(client, POLL_MS);
  const atTarget = await status(client);
  assert.equal(atTarget.level, 90);
  assert.deepEqual(atTarget.next, { leaveAt: MON_LEAVE, startAt: MON_LEAVE, target: 90 });

  // One point below the target and the rate asks for one minute.
  device.set({ level: 89 });
  await advance(client, POLL_MS);
  const below = await status(client);
  assert.equal(below.level, 89);
  assert.deepEqual(below.next, { leaveAt: MON_LEAVE, startAt: MON_LEAVE - 60000, target: 90 });
});

test("schedule: the lead uses the ewma rate after three updates", async (t) => {
  // 1/30 of a percent per poll: about 1 %/min, so the level never leaves charging.
  const device = await startDevice({ level: 50, chargePerRead: 1 / 30 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);
  await setSchedule(client);

  // One poll per advance, so the level of every poll is known.
  const polls = [{ now: T0, level: (await status(client)).level }];
  for (let index = 0; index < 120; index++) {
    const now = await advance(client, POLL_MS);
    polls.push({ now, level: (await status(client)).level });
  }

  // SPEC §9: the mark is set when the phase becomes charging (the first poll
  // changed it from starting), then every poll whose level rose feeds a sample.
  assert.equal(polls[0].level, 50);
  let mark = { at: polls[0].now, level: polls[0].level };
  let ewma = null;
  let updates = 0;
  for (let index = 1; index < polls.length; index++) {
    const { now, level } = polls[index];
    if (level > polls[index - 1].level) {
      const sample = (level - mark.level) / ((now - mark.at) / 60000);
      ewma = updates === 0 ? sample : 0.2 * sample + 0.8 * ewma;
      updates += 1;
      mark = { at: now, level };
    }
  }

  assert.ok(updates >= 3, `expected at least 3 rate updates, got ${updates}`);
  const level = polls.at(-1).level;
  const fromEwma = lead(level, { rate: ewma });
  const fromDefault = lead(level, { rate: 1.0 });
  assert.notEqual(fromEwma, fromDefault, "the test needs the ewma to change the lead");

  const stored = readJson(join(daemon.stateDir, "state.json"));
  assert.equal(stored.rate.updates, updates);
  assert.ok(Math.abs(stored.rate.ewma - ewma) < 1e-9, `stored ewma ${stored.rate.ewma} vs computed ${ewma}`);

  const after = await status(client);
  assert.equal(after.level, level);
  assert.deepEqual(after.next, { leaveAt: MON_LEAVE, startAt: MON_LEAVE - fromEwma * 60000, target: 90 });
});

test("schedule: a spring forward leave uses the instant of the jump", async (t) => {
  // SPEC §10.2: Europe/Berlin 2026-03-29 02:30 -> 1774746000000, the local 03:00.
  const clock = zoned(BERLIN, 2026, 3, 28, 12, 0); // a day before
  const device = await startDevice({ level: 50 });
  const daemon = await startDaemon({ device, clock });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client, { leave: { sun: "02:30" } });
  const next = (await status(client)).next;
  assert.deepEqual(next, { leaveAt: 1774746000000, startAt: 1774746000000 - 40 * 60000, target: 90 });
  assert.equal(readAs(BERLIN, 1774746000000), "2026-03-29 03:00");
});

test("schedule: a fall back leave uses the first of the two instants", async (t) => {
  // SPEC §10.2: Europe/Berlin 2026-10-25 02:30 -> 1792888200000, the first (CEST) one.
  const clock = zoned(BERLIN, 2026, 10, 24, 12, 0);
  const device = await startDevice({ level: 50 });
  const daemon = await startDaemon({ device, clock });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client, { leave: { sun: "02:30" } });
  const next = (await status(client)).next;
  assert.deepEqual(next, { leaveAt: 1792888200000, startAt: 1792888200000 - 40 * 60000, target: 90 });
  assert.equal(readAs(BERLIN, 1792888200000), "2026-10-25 02:30");
  // The wall clock reads 02:30 again an hour later: the earlier one was chosen.
  assert.equal(readAs(BERLIN, 1792888200000 + 3600000), "2026-10-25 02:30");
});

test("schedule: New York fall back uses the first of the two instants", async (t) => {
  // SPEC §10.2: America/New_York 2026-11-01 01:30 -> 1793511000000.
  const clock = zoned(NEW_YORK, 2026, 10, 31, 12, 0);
  const device = await startDevice({ level: 50 });
  const daemon = await startDaemon({ device, clock });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client, { timezone: NEW_YORK, leave: { sun: "01:30" } });
  const next = (await status(client)).next;
  assert.deepEqual(next, { leaveAt: 1793511000000, startAt: 1793511000000 - 40 * 60000, target: 90 });
  assert.equal(readAs(NEW_YORK, 1793511000000), "2026-11-01 01:30");
  assert.equal(readAs(NEW_YORK, 1793511000000 + 3600000), "2026-11-01 01:30");
});

test("schedule: a top-up starts at startAt and ends at leaveAt", async (t) => {
  const startAt = MON_LEAVE - lead(70) * 60000; // level 70 -> 20 minutes
  const device = await startDevice({ level: 70 });
  const daemon = await startDaemon({ device, clock: startAt - POLL_MS });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  assert.deepEqual((await status(client)).next, { leaveAt: MON_LEAVE, startAt, target: 90 });

  // The poll at startAt starts the top-up: topup-start, mode, then the follow-up phase.
  assert.equal(await advance(client, POLL_MS), startAt);
  const events = readEvents(daemon.stateDir);
  const at = events.findIndex((event) => event.type === "topup-start");
  assert.ok(at >= 0, `no topup-start in ${tail(events)}`);
  assert.deepEqual(events[at], { t: startAt, type: "topup-start", leaveAt: MON_LEAVE, startAt });
  assert.deepEqual(events[at + 1], { t: startAt, type: "mode", mode: "topup", prev: "hold" });
  assert.deepEqual(events[at + 2], { t: startAt, type: "phase", phase: "charging", prev: "sailing" });

  const running = await status(client);
  assert.equal(running.mode, "topup");
  assert.equal(running.phase, "charging");

  // One long advance to the leave instant: the top-up ends with reason leave.
  assert.equal(await advance(client, MON_LEAVE - startAt), MON_LEAVE);
  const ended = readEvents(daemon.stateDir);
  const endAt = ended.findIndex((event) => event.type === "topup-end");
  assert.ok(endAt >= 0, `no topup-end in ${tail(ended)}`);
  assert.deepEqual(ended[endAt], { t: MON_LEAVE, type: "topup-end", leaveAt: MON_LEAVE, reason: "leave" });
  assert.deepEqual(ended[endAt + 1], { t: MON_LEAVE, type: "mode", mode: "hold", prev: "topup" });
  assert.deepEqual(ended[endAt + 2], { t: MON_LEAVE, type: "phase", phase: "sailing", prev: "charging" });

  const after = await status(client);
  assert.equal(after.mode, "hold");
  assert.equal(after.phase, "sailing"); // level 70 is above the hold band

  const state = readJson(join(daemon.stateDir, "state.json"));
  assert.deepEqual(state.lastSchedule, { leaveAt: MON_LEAVE, result: "done" });
  assert.equal(state.mode, "hold");
  assert.equal(state.prevMode, "hold");
});

test("schedule: an unplugged start is skipped", async (t) => {
  const startAt = MON_LEAVE - lead(50) * 60000;
  const device = await startDevice({ level: 50, plugged: false });
  const daemon = await startDaemon({ device, clock: startAt - POLL_MS });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  assert.equal(await advance(client, POLL_MS), startAt);

  const events = readEvents(daemon.stateDir);
  assert.deepEqual(events.at(-1), { t: startAt, type: "skipped", leaveAt: MON_LEAVE });
  assert.equal(events.filter((event) => event.type === "topup-start").length, 0);
  assert.equal(events.filter((event) => event.type === "mode").length, 0);

  const now = await status(client);
  assert.equal(now.mode, "hold");
  assert.equal(now.phase, "on-battery");

  const state = readJson(join(daemon.stateDir, "state.json"));
  assert.deepEqual(state.lastSchedule, { leaveAt: MON_LEAVE, result: "skipped" });
});

test("schedule: a jump across startAt starts the top-up at once", async (t) => {
  const startAt = MON_LEAVE - lead(70) * 60000;
  const device = await startDevice({ level: 70 });
  const daemon = await startDaemon({ device, clock: startAt - 120000 });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  const to = await jump(client, 240000); // lands 2 minutes after startAt
  assert.equal(to, startAt + 120000);

  const events = readEvents(daemon.stateDir);
  const at = events.findIndex((event) => event.type === "topup-start");
  assert.ok(at >= 0, `no topup-start in ${tail(events)}`);
  assert.deepEqual(events[at], { t: to, type: "topup-start", leaveAt: MON_LEAVE, startAt });
  assert.deepEqual(events[at + 1], { t: to, type: "mode", mode: "topup", prev: "hold" });
  assert.deepEqual(events[at + 2], { t: to, type: "phase", phase: "charging", prev: "sailing" });

  const now = await status(client);
  assert.equal(now.mode, "topup");
});

test("schedule: a jump past the leave is missed", async (t) => {
  const startAt = MON_LEAVE - lead(70) * 60000;
  const device = await startDevice({ level: 70 });
  const daemon = await startDaemon({ device, clock: startAt - 120000 });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  const to = await jump(client, MON_LEAVE - (startAt - 120000) + 120000);
  assert.equal(to, MON_LEAVE + 120000);

  const events = readEvents(daemon.stateDir);
  const at = events.findIndex((event) => event.type === "missed");
  assert.ok(at >= 0, `no missed in ${tail(events)}`);
  assert.deepEqual(events[at], { t: to, type: "missed", leaveAt: MON_LEAVE });
  assert.equal(events.filter((event) => event.type === "topup-start").length, 0);

  const now = await status(client);
  assert.equal(now.mode, "hold");

  const state = readJson(join(daemon.stateDir, "state.json"));
  assert.deepEqual(state.lastSchedule, { leaveAt: MON_LEAVE, result: "missed" });
});

test("schedule: unplugging after topupTarget ends the top-up with unplug", async (t) => {
  const startAt = MON_LEAVE - lead(88) * 60000;
  const device = await startDevice({ level: 88 });
  const daemon = await startDaemon({ device, clock: startAt - POLL_MS });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  await advance(client, POLL_MS);
  assert.equal((await status(client)).mode, "topup");

  // Exactly topupTarget counts: the level is noted as having reached it.
  device.set({ level: 90 });
  await advance(client, POLL_MS);
  assert.equal((await status(client)).mode, "topup");

  device.set({ plugged: false });
  const to = await advance(client, POLL_MS);
  const events = readEvents(daemon.stateDir);
  const at = events.findIndex((event) => event.type === "topup-end");
  assert.ok(at >= 0, `no topup-end in ${tail(events)}`);
  assert.deepEqual(events[at], { t: to, type: "topup-end", leaveAt: MON_LEAVE, reason: "unplug" });
  assert.deepEqual(events[at + 1], { t: to, type: "mode", mode: "hold", prev: "topup" });
  assert.deepEqual(events[at + 2], { t: to, type: "phase", phase: "on-battery", prev: "holding" });

  const now = await status(client);
  assert.equal(now.mode, "hold");
  assert.equal(now.phase, "on-battery");

  const state = readJson(join(daemon.stateDir, "state.json"));
  assert.deepEqual(state.lastSchedule, { leaveAt: MON_LEAVE, result: "done" });
});

test("schedule: unplugging before topupTarget keeps the top-up running", async (t) => {
  const startAt = MON_LEAVE - lead(80) * 60000;
  const device = await startDevice({ level: 80 });
  const daemon = await startDaemon({ device, clock: startAt - POLL_MS });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  await advance(client, POLL_MS);
  assert.equal((await status(client)).mode, "topup");

  device.set({ plugged: false });
  await advance(client, POLL_MS);
  const events = readEvents(daemon.stateDir);
  assert.equal(events.filter((event) => event.type === "topup-end").length, 0);
  const unplugged = await status(client);
  assert.equal(unplugged.mode, "topup");
  assert.equal(unplugged.phase, "on-battery");

  // Plugged in again, the top-up carries on charging.
  device.set({ plugged: true });
  await advance(client, POLL_MS);
  const back = await status(client);
  assert.equal(back.mode, "topup");
  assert.equal(back.phase, "charging");
});

test("schedule: a client mode cancels the top-up", async (t) => {
  const startAt = MON_LEAVE - lead(70) * 60000;
  const device = await startDevice({ level: 70 });
  const daemon = await startDaemon({ device, clock: startAt - POLL_MS });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  await advance(client, POLL_MS);
  assert.equal((await status(client)).mode, "topup");

  const reply = await client.request("mode", { mode: "full" });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { mode: "full", target: 60 });

  const events = readEvents(daemon.stateDir);
  const at = events.findIndex((event) => event.type === "topup-end");
  assert.ok(at >= 0, `no topup-end in ${tail(events)}`);
  assert.deepEqual(events[at], { t: startAt, type: "topup-end", leaveAt: MON_LEAVE, reason: "cancelled" });
  assert.deepEqual(events[at + 1], { t: startAt, type: "mode", mode: "full", prev: "topup" });

  const now = await status(client);
  assert.equal(now.mode, "full");
  assert.equal(now.phase, "charging");

  const state = readJson(join(daemon.stateDir, "state.json"));
  assert.deepEqual(state.lastSchedule, { leaveAt: MON_LEAVE, result: "cancelled" });
  assert.equal(state.mode, "full");
  assert.equal(state.prevMode, "hold");
});

test("schedule: a top-up never sails", async (t) => {
  const startAt = MON_LEAVE - lead(61) * 60000;
  const device = await startDevice({ level: 61 });
  const daemon = await startDaemon({ device, clock: startAt - POLL_MS });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  await advance(client, POLL_MS);
  assert.equal((await status(client)).mode, "topup");

  // Well above topupTarget + 2: a hold at the same level would sail.
  device.set({ level: 95 });
  const to = await advance(client, POLL_MS);
  const now = await status(client);
  assert.equal(now.mode, "topup");
  assert.equal(now.phase, "holding");

  const events = readEvents(daemon.stateDir);
  assert.deepEqual(events.at(-1), { t: to, type: "phase", phase: "holding", prev: "charging" });
  assert.equal(events.filter((event) => event.phase === "sailing").length, 0);
  assert.equal(device.commands.filter((command) => command.op === "adapter" && command.on === false).length, 0);
  const last = device.commands.at(-1);
  assert.deepEqual([last.op, last.on], ["charge", false]);
});

test("schedule: no schedule work during device-error", async (t) => {
  const startAt = MON_LEAVE - lead(70) * 60000;
  const clock = startAt - 240000;
  const device = await startDevice({ level: 70 });
  const daemon = await startDaemon({ device, clock });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await setSchedule(client);
  // Three bad readings in a row -> device-error at clock + 6000.
  device.fault({ type: "garbage", count: 100 });
  for (let index = 0; index < 3; index++) await advance(client, POLL_MS);
  const broken = await status(client);
  assert.equal(broken.phase, "device-error");
  assert.equal(broken.device.failures, 3);
  const enteredAt = clock + 3 * POLL_MS;

  // startAt passes inside the error: nothing happens, not even a skip.
  const afterStart = await advance(client, startAt + 6000 - enteredAt);
  assert.ok(afterStart > startAt, `clock ${afterStart} did not pass startAt ${startAt}`);
  assert.equal((await status(client)).phase, "device-error");
  const during = readEvents(daemon.stateDir);
  assert.equal(during.filter((event) => ["topup-start", "skipped", "missed"].includes(event.type)).length, 0, tail(during));

  // Recovery: the next attempt is good, so the schedule check that follows starts it.
  await device.clearFaults();
  await advance(client, 60000);
  const events = readEvents(daemon.stateDir);
  const okAt = events.findIndex((event) => event.type === "device-ok");
  const startAt2 = events.findIndex((event) => event.type === "topup-start");
  assert.ok(okAt >= 0, `no device-ok in ${tail(events)}`);
  assert.ok(startAt2 > okAt, `topup-start before device-ok in ${tail(events)}`);
  assert.deepEqual(
    { leaveAt: events[startAt2].leaveAt, startAt: events[startAt2].startAt },
    { leaveAt: MON_LEAVE, startAt },
  );
  const now = await status(client);
  assert.equal(now.mode, "topup");
  assert.equal(now.phase, "charging");
});
