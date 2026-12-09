// faults: bad readings (§6.2), the failure counter (§6.4), stale readings
// (§6.3), device-error and its backoff (§7), reconnect (§6.1) and recovery.
//
// Black box: the device helper injects each §6.2 fault type on the wire and
// the checks read the daemon's own view back through status, events.jsonl and
// the device's read/connection counters.
//
// Extreme inputs worth remembering here: 500 ms real timeouts (the one place
// clock time does not drive the daemon), 50 bad replies in a row, a frozen
// seq at exactly 10000 ms, garbage on every attempt for a whole backoff
// ladder, and a clock.jump that lands between two backoff instants.
import test from "node:test";
import assert from "node:assert/strict";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { advance, connect, jump, readEvents, status } from "../lib/client.mjs";
import { POLL_MS, T0 } from "../lib/env.mjs";

const deviceErrors = (daemon) => readEvents(daemon.stateDir).filter((event) => event.type === "device-error");

/** Push `type` onto a fresh daemon's device and let three polls go bad. */
async function threeBadReads(t, type) {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type, count: 3 });
  const failures = [];
  for (let poll = 0; poll < 3; poll++) {
    await advance(client, POLL_MS);
    failures.push((await status(client)).device.failures);
  }
  return { device, daemon, client, failures, last: await status(client) };
}

test("faults: one timeout costs 500 ms of real time and is not an error", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "timeout", count: 1 });
  const startedAt = Date.now();
  await advance(client, POLL_MS);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 500, `the 500 ms device timeout should take >= 500 ms, took ${elapsed} ms`);

  const bad = await status(client);
  assert.equal(bad.device.ok, false);
  assert.equal(bad.device.failures, 1);
  assert.equal(bad.phase, "holding"); // the policy still runs on the good reading
  assert.equal(deviceErrors(daemon).length, 0);

  // The timeout closes the device connection; the next poll reconnects.
  const connections = device.connections;
  await advance(client, POLL_MS);
  const good = await status(client);
  assert.equal(good.device.ok, true);
  assert.equal(good.device.failures, 0);
  assert.equal(good.phase, "holding");
  assert.ok(device.connections > connections, "the daemon reconnected after the timeout");
  assert.equal(deviceErrors(daemon).length, 0);
});

test("faults: a garbage line and an ok:false reply use the parse and reply reasons", async (t) => {
  for (const [type, reason] of [
    ["garbage", "parse"],
    ["okFalse", "reply"],
  ]) {
    const { daemon, failures, last } = await threeBadReads(t, type);
    assert.deepEqual(failures, [1, 2, 3], `${type}: failures rise one per bad reading`);
    assert.equal(last.device.ok, false, `${type}: device.ok`);
    assert.equal(last.phase, "device-error", `${type}: phase`);
    const errors = deviceErrors(daemon);
    assert.equal(errors.length, 1, `${type}: one device-error event`);
    assert.equal(errors[0].reason, reason, `${type}: reason`);
  }
});

test("faults: every bad-field shape uses the field reason", async (t) => {
  for (const type of ["wrongType", "outOfRange", "badTemp", "missingField"]) {
    const { daemon, failures, last } = await threeBadReads(t, type);
    assert.deepEqual(failures, [1, 2, 3], `${type}: failures rise one per bad reading`);
    assert.equal(last.phase, "device-error", `${type}: phase`);
    const errors = deviceErrors(daemon);
    assert.equal(errors.length, 1, `${type}: one device-error event`);
    assert.equal(errors[0].reason, "field", `${type}: reason`);
  }
});

test("faults: a slow reply is a good reading", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "slow", count: 1 });
  const startedAt = Date.now();
  await advance(client, POLL_MS);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 90, `a 100 ms reply should take about 100 ms, took ${elapsed} ms`);

  const current = await status(client);
  assert.equal(current.device.ok, true);
  assert.equal(current.device.failures, 0);
  assert.equal(current.phase, "holding");
  assert.equal(deviceErrors(daemon).length, 0);
});

test("faults: a frozen seq stays good for 10 s of clock and is then stale", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "stale" });

  // 2 s, 4 s, 6 s and 8 s after the first sighting of this seq: still good.
  for (let poll = 1; poll <= 4; poll++) {
    await advance(client, POLL_MS);
    const current = await status(client);
    assert.equal(current.device.ok, true, `poll ${poll + 1} at ${poll * 2} s is not stale`);
    assert.equal(current.device.failures, 0, `poll ${poll + 1} at ${poll * 2} s has no failure`);
  }

  // At exactly 10000 ms the same seq is stale: failures 1, 2, 3.
  for (const failures of [1, 2, 3]) {
    await advance(client, POLL_MS);
    const current = await status(client);
    assert.equal(current.device.ok, false, "stale reading is bad");
    assert.equal(current.device.failures, failures);
  }

  const errors = deviceErrors(daemon);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, "stale");
  assert.equal((await status(client)).phase, "device-error");
});

test("faults: three timeouts enter device-error with the fail-safe commands", async (t) => {
  const device = await startDevice({ level: 60, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "holding");
  // Both controls already on after the two failed polls: the fail-safe must
  // send them anyway (§7).
  device.fault({ type: "timeout", count: 3 });
  await advance(client, 2 * POLL_MS);
  assert.equal((await status(client)).device.failures, 2);
  device.set({ charging: true, adapter: true });
  const before = device.commands.length;

  await advance(client, POLL_MS);

  const failed = await status(client);
  assert.equal(failed.phase, "device-error");
  assert.equal(failed.device.ok, false);
  assert.equal(failed.device.failures, 3);

  const failSafe = device.commands.slice(before).map((command) => [command.op, command.on]);
  assert.deepEqual(failSafe, [
    ["charge", true],
    ["adapter", true],
  ]);

  const errors = deviceErrors(daemon);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, "timeout");
});

test("faults: the backoff ladder lands on E+2000, E+6000, E+14000 and E+30000", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "garbage" });
  await advance(client, 3 * POLL_MS);
  const entered = deviceErrors(daemon);
  assert.equal(entered.length, 1);
  const E = entered[0].t;
  assert.equal(E, T0 + 3 * POLL_MS);
  assert.equal(device.reads, 4, "the startup read plus three bad polls");
  assert.equal((await status(client)).device.failures, 3);

  const readsAt = async (ms, expected, label) => {
    const before = device.reads;
    await advance(client, ms);
    assert.equal(device.reads - before, expected, `${label}: reads`);
  };

  await readsAt(2000, 1, "E+2000"); // attempt 1
  await readsAt(2000, 0, "E+4000");
  await readsAt(2000, 1, "E+6000"); // attempt 2
  await readsAt(2000, 0, "E+8000");
  await readsAt(2000, 0, "E+10000");
  await readsAt(4000, 1, "E+14000"); // attempt 3
  await readsAt(2000, 0, "E+16000");
  await readsAt(8000, 0, "E+24000");
  await readsAt(6000, 1, "E+30000"); // attempt 4
  await readsAt(2000, 0, "E+32000");
  await readsAt(30000, 1, "E+62000"); // attempt 5: +60000 from the last one
  await readsAt(2000, 0, "E+64000");

  assert.equal(deviceErrors(daemon).length, 1, "no second device-error event");
  assert.equal(readEvents(daemon.stateDir).filter((event) => event.type === "device-ok").length, 0);
  assert.equal((await status(client)).phase, "device-error");
});

// The daemon starts at T0, so the third bad poll of `advance(3 * POLL_MS)` is T0+6000.

test("faults: a good attempt clears the error and the 2 s grid resumes", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "garbage" });
  await advance(client, 3 * POLL_MS);
  assert.equal((await status(client)).phase, "device-error");

  await device.clearFaults();
  const readsBefore = device.reads;
  await advance(client, POLL_MS); // attempt 1 at E+2000, now good

  const recovered = await status(client);
  assert.equal(recovered.device.ok, true);
  assert.equal(recovered.device.failures, 0);
  assert.equal(recovered.phase, "holding", "the policy runs at once on the good reading");
  assert.equal(device.reads, readsBefore + 1);
  assert.equal(readEvents(daemon.stateDir).filter((event) => event.type === "device-ok").length, 1);

  // The next regular poll is the next grid instant (the attempt was on it).
  await advance(client, POLL_MS);
  assert.equal(device.reads, readsBefore + 2);
  assert.equal(readEvents(daemon.stateDir).filter((event) => event.type === "device-ok").length, 1);
});

test("faults: a closed device socket is a connect failure and then a reconnect", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const connections = device.connections;
  device.fault({ type: "close", count: 1 });
  await advance(client, POLL_MS);

  const dropped = await status(client);
  assert.equal(dropped.device.ok, false);
  assert.equal(dropped.device.failures, 1);
  assert.equal(dropped.phase, "holding");

  await advance(client, POLL_MS);
  const back = await status(client);
  assert.equal(back.device.ok, true);
  assert.equal(back.device.failures, 0);
  assert.equal(back.phase, "holding");
  assert.equal(device.reads, 2, "the read after the close went through");
  assert.ok(device.connections >= connections + 1, "the daemon reconnected");
});

test("faults: refused connects give device-error reason connect and recover", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  await device.fault({ type: "refuse" });
  await advance(client, 3 * POLL_MS);

  const failed = await status(client);
  assert.equal(failed.phase, "device-error");
  assert.equal(failed.device.ok, false);
  assert.equal(failed.device.failures, 3);
  const errors = deviceErrors(daemon);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, "connect");

  await device.clearFaults();
  await advance(client, POLL_MS); // attempt 1 at E+2000
  const recovered = await status(client);
  assert.equal(recovered.device.ok, true);
  assert.equal(recovered.device.failures, 0);
  assert.equal(recovered.phase, "holding");
  assert.equal(readEvents(daemon.stateDir).filter((event) => event.type === "device-ok").length, 1);
});

test("faults: bad readings keep the last good level in status", async (t) => {
  const device = await startDevice({ level: 58, tempC: 33 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const good = await status(client);
  assert.equal(good.level, 58);

  device.fault({ type: "garbage" });
  await advance(client, 2 * POLL_MS);

  const bad = await status(client);
  assert.equal(bad.device.ok, false);
  assert.equal(bad.device.failures, 2);
  assert.equal(bad.level, 58, "the last good level is kept");
  assert.equal(bad.plugged, true);
  assert.equal(bad.tempC, 33);
  assert.equal(bad.phase, "holding", "the policy still runs on the earlier reading");
});

test("faults: status during device-error shows ok false and rising failures", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "garbage" });
  await advance(client, 3 * POLL_MS);

  const first = await status(client);
  assert.equal(first.phase, "device-error");
  assert.equal(first.device.ok, false);
  assert.equal(first.device.failures, 3);

  await advance(client, POLL_MS); // attempt 1
  assert.equal((await status(client)).device.failures, 4);
  await advance(client, 2 * POLL_MS); // attempt 2 at E+6000
  const later = await status(client);
  assert.equal(later.phase, "device-error");
  assert.equal(later.device.ok, false);
  assert.equal(later.device.failures, 5);
});

test("faults: 50 garbage replies in a row do not kill the daemon", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "garbage" });
  // Step through the backoff ladder in bounded chunks until 50 bad reads.
  for (let guard = 0; device.reads < 50; guard++) {
    assert.ok(guard < 200, `the daemon made only ${device.reads} reads`);
    await advance(client, 60_000);
  }

  const current = await status(client);
  assert.equal(current.phase, "device-error");
  assert.equal(current.device.ok, false);
  assert.equal(current.device.failures, device.reads - 1, "every read after the startup one failed");
  assert.ok(device.reads >= 50);
  assert.equal(deviceErrors(daemon).length, 1, "one device-error for the whole episode");

  await device.clearFaults();
  await advance(client, 60_000); // the next attempt is good
  const recovered = await status(client);
  assert.equal(recovered.device.ok, true);
  assert.equal(recovered.device.failures, 0);
  assert.notEqual(recovered.phase, "device-error");
});

test("faults: a jump during device-error restarts the backoff at the landing time", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  device.fault({ type: "garbage" });
  await advance(client, 3 * POLL_MS);
  const E = deviceErrors(daemon)[0].t;
  assert.equal(E, T0 + 3 * POLL_MS);
  const readsAtEntry = device.reads;
  assert.equal(readsAtEntry, 4, "the startup read plus three bad polls");

  // Land at E+1000: one attempt at the landing time, then +2000 and +6000.
  const to = await jump(client, 1000);
  assert.equal(to, E + 1000);
  assert.equal(device.reads, readsAtEntry + 1, "the jump runs one attempt at the landing time");

  let before = device.reads;
  await advance(client, 2000); // to + 2000
  assert.equal(device.reads - before, 1, "next attempt at to+2000");
  before = device.reads;
  await advance(client, 2000); // to + 4000
  assert.equal(device.reads - before, 0, "no attempt at to+4000");
  before = device.reads;
  await advance(client, 2000); // to + 6000
  assert.equal(device.reads - before, 1, "next attempt at to+6000");

  assert.equal(deviceErrors(daemon).length, 1, "the jump logs no second device-error");
  assert.equal((await status(client)).phase, "device-error");
});
