// The fault device, checked with a raw socket client (no Ballast build needed).
//
// Extreme inputs this file covers: level 0 and 100 (clamped), fractional
// charge/drain rates, a fault count of 1 and of Infinity, a request split over
// two writes, two requests joined in one write, a reply that never comes, a
// server that is refusing, and a connection destroyed mid-request.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { startDevice } from "../lib/device.mjs";
import { sleep } from "../lib/env.mjs";

const TIMEOUT_MARK = Symbol("timeout");

function connectRaw(path) {
  const socket = net.connect(path);
  const lines = [];
  const waiters = [];
  let buffer = "";
  let closed = false;

  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
      else lines.push(line);
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter.resolve(null);
  });

  return {
    socket,
    get closed() {
      return closed;
    },
    open() {
      return new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
    },
    send(value) {
      socket.write(typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
    },
    /** Resolve with the next line, null on close, TIMEOUT_MARK on timeout. */
    nextLine(timeoutMs = 1000) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiter = {
          done: false,
          resolve(line) {
            if (waiter.done) return;
            waiter.done = true;
            clearTimeout(timer);
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            resolve(line);
          },
        };
        const timer = setTimeout(() => {
          if (waiter.done) return;
          waiter.done = true;
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolve(TIMEOUT_MARK);
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    destroy() {
      socket.destroy();
    },
  };
}

async function clientFor(t, path) {
  const client = connectRaw(path);
  t.after(() => client.destroy());
  await client.open();
  return client;
}

async function readReply(client, id = 1) {
  client.send({ id, op: "read" });
  const line = await client.nextLine();
  assert.notEqual(line, TIMEOUT_MARK, "the device did not reply to read");
  assert.equal(typeof line, "string", "the device closed the connection instead of replying");
  return JSON.parse(line);
}

async function deviceFor(t, opts = {}) {
  const device = await startDevice(opts);
  t.after(() => device.close());
  return device;
}

test("device: read replies with every SPEC §5 field and the documented defaults", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);

  const reply = await readReply(client, 7);
  assert.deepEqual(reply, {
    id: 7,
    ok: true,
    seq: 1,
    level: 60,
    raw: 58,
    plugged: true,
    charging: true,
    adapter: true,
    tempC: 30,
    adapterW: 60,
    currentMa: 0,
  });
});

test("device: each read raises seq by one, and reads are counted", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);

  const first = await readReply(client);
  const second = await readReply(client);
  const third = await readReply(client);
  assert.deepEqual([first.seq, second.seq, third.seq], [1, 2, 3]);
  assert.equal(device.reads, 3);
  assert.equal(device.state.seq, 3);
});

test("device: chargePerRead applies per read and fractions accumulate", async (t) => {
  const device = await deviceFor(t, { chargePerRead: 0.4 });
  const client = await clientFor(t, device.path);

  const levels = [];
  for (let index = 0; index < 5; index++) levels.push((await readReply(client)).level);
  // 60.4, 60.8, 61.2, 61.6, 62.0 rounded
  assert.deepEqual(levels, [60, 61, 61, 62, 62]);
  assert.ok(Math.abs(device.state.levelFrac - 62) < 1e-9, `fraction drifted: ${device.state.levelFrac}`);
});

test("device: adapter off while plugged drains, so does unplugging", async (t) => {
  const sail = await deviceFor(t, { level: 60, adapter: false, drainPerRead: 2 });
  const sailClient = await clientFor(t, sail.path);
  assert.equal((await readReply(sailClient)).level, 58);

  const battery = await deviceFor(t, { level: 30, plugged: false, drainPerRead: 1.5 });
  const batteryClient = await clientFor(t, battery.path);
  const reading = await readReply(batteryClient);
  assert.equal(reading.level, 29); // 28.5 rounds to 29
  assert.equal(reading.plugged, false);
});

test("device: the reported level is clamped to 0 and 100", async (t) => {
  const full = await deviceFor(t, { level: 99.5, chargePerRead: 1 });
  const fullClient = await clientFor(t, full.path);
  assert.equal((await readReply(fullClient)).level, 100);
  assert.equal(full.state.level, 100);

  const empty = await deviceFor(t, { level: 4, adapter: false, drainPerRead: 10 });
  const emptyClient = await clientFor(t, empty.path);
  assert.equal((await readReply(emptyClient)).level, 0);
  assert.equal(empty.state.level, 0);
});

test("device: charge and adapter set the controls and are logged in arrival order", async (t) => {
  const device = await deviceFor(t, {});
  const client = await clientFor(t, device.path);

  client.send({ id: 2, op: "charge", on: false });
  assert.deepEqual(JSON.parse(await client.nextLine()), { id: 2, ok: true });
  client.send({ id: 3, op: "adapter", on: false });
  assert.deepEqual(JSON.parse(await client.nextLine()), { id: 3, ok: true });

  const reading = await readReply(client, 4);
  assert.equal(reading.charging, false);
  assert.equal(reading.adapter, false);
  assert.equal(device.commands.length, 2);
  assert.deepEqual(
    device.commands.map((command) => [command.op, command.on]),
    [
      ["charge", false],
      ["adapter", false],
    ],
  );
  for (const command of device.commands) assert.equal(typeof command.at, "number");
});

test("device: an unknown op replies ok false and is not logged", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);

  client.send({ id: 9, op: "explode" });
  assert.deepEqual(JSON.parse(await client.nextLine()), { id: 9, ok: false });
  assert.equal(device.commands.length, 0);
});

test("device: a line that is not JSON gets an ok:false reply, not a crash", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);

  client.send("{nope\n");
  assert.deepEqual(JSON.parse(await client.nextLine()), { id: null, ok: false });
  assert.equal((await readReply(client)).ok, true);
});

test("device: garbage writes a line that is not JSON", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "garbage" });

  client.send({ id: 1, op: "read" });
  const line = await client.nextLine();
  assert.equal(line, "{not json");
  assert.throws(() => JSON.parse(line));
});

test("device: okFalse replies with only id and ok", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "okFalse" });

  client.send({ id: 12, op: "read" });
  assert.deepEqual(JSON.parse(await client.nextLine()), { id: 12, ok: false });
});

test("device: wrongType sends level as a string", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "wrongType" });

  const reply = await readReply(client);
  assert.equal(reply.level, "60");
  assert.equal(typeof reply.level, "string");
});

test("device: outOfRange sends level 150", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "outOfRange" });

  assert.equal((await readReply(client)).level, 150);
});

test("device: badTemp sends tempC null", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "badTemp" });

  assert.equal((await readReply(client)).tempC, null);
});

test("device: missingField leaves plugged out of the reply", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "missingField" });

  const reply = await readReply(client);
  assert.equal("plugged" in reply, false);
  assert.equal(reply.ok, true);
});

test("device: stale keeps seq unchanged while the reading stays good", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);

  assert.equal((await readReply(client)).seq, 1);
  device.fault({ type: "stale", count: 2 });
  assert.equal((await readReply(client)).seq, 1);
  assert.equal((await readReply(client)).seq, 1);
  assert.equal((await readReply(client)).seq, 2);
});

test("device: slow replies after about 100 ms and the reading is good", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "slow" });

  const startedAt = Date.now();
  const reply = await readReply(client, 3);
  const elapsed = Date.now() - startedAt;
  assert.equal(reply.ok, true);
  assert.equal(reply.id, 3);
  assert.ok(elapsed >= 90, `slow reply came after only ${elapsed} ms`);
  assert.ok(elapsed < 600, `slow reply came after ${elapsed} ms, too close to the daemon's 500 ms timeout`);
});

test("device: timeout leaves the request unanswered for at least 1500 ms", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "timeout", count: 1 });

  const startedAt = Date.now();
  client.send({ id: 1, op: "read" });
  await sleep(200);
  assert.equal(device.pending, 1, "a timed-out request must still be pending after 200 ms");

  const line = await client.nextLine(1400);
  assert.equal(line, TIMEOUT_MARK, "the device answered a request it should have left hanging");

  await device.waitFor((current) => current.pending === 0, 2500);
  const forgottenAfter = Date.now() - startedAt;
  assert.ok(forgottenAfter >= 1500, `the request was forgotten after only ${forgottenAfter} ms`);
  assert.equal(client.closed, false, "a timeout must not close the connection");

  // The next read still works, on the same connection.
  assert.equal((await readReply(client, 2)).ok, true);
});

test("device: close destroys the connection on the next request without replying", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "close", count: 1 });

  client.send({ id: 1, op: "read" });
  const line = await client.nextLine(1000);
  assert.equal(line, null, "a close fault must not send a reply");

  const next = await clientFor(t, device.path);
  assert.equal((await readReply(next)).ok, true, "the device must accept a reconnect after a close fault");
});

test("device: refuse makes connects fail and clearFaults listens again", async (t) => {
  const device = await deviceFor(t);
  device.fault({ type: "refuse" });

  const refused = connectRaw(device.path);
  t.after(() => refused.destroy());
  await assert.rejects(refused.open(), /ENOENT|ECONNREFUSED/);

  await device.clearFaults();
  const again = await clientFor(t, device.path);
  assert.equal((await readReply(again)).ok, true);
});

test("device: a fault count applies to exactly that many reads", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "okFalse", count: 2 });

  assert.equal((await readReply(client)).ok, false);
  assert.equal((await readReply(client)).ok, false);
  assert.equal((await readReply(client)).ok, true);
});

test("device: control ops are not hit by read faults (count survives them)", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);
  device.fault({ type: "garbage", count: 1 });

  client.send({ id: 1, op: "charge", on: false });
  assert.deepEqual(JSON.parse(await client.nextLine()), { id: 1, ok: true });

  client.send({ id: 2, op: "read" });
  assert.equal(await client.nextLine(), "{not json");
});

test("device: requests split across writes and joined in one write both work", async (t) => {
  const device = await deviceFor(t);
  const client = await clientFor(t, device.path);

  client.send('{"id":1,"op":"re');
  await sleep(20);
  client.send('ad"}\n');
  assert.equal((await client.nextLine()).startsWith('{"id":1,"ok":true'), true);

  client.send('{"id":2,"op":"read"}\n{"id":3,"op":"read"}\n');
  const two = JSON.parse(await client.nextLine());
  const three = JSON.parse(await client.nextLine());
  assert.deepEqual([two.id, three.id], [2, 3]);
});

test("device: several connections over its life", async (t) => {
  const device = await deviceFor(t);
  const first = await clientFor(t, device.path);
  const second = await clientFor(t, device.path);

  assert.equal((await readReply(first, 1)).id, 1);
  assert.equal((await readReply(second, 2)).id, 2);
  assert.equal(device.connections, 2);
});

test("device: waitFor resolves on a match and rejects with state on timeout", async (t) => {
  const device = await deviceFor(t);
  device.set({ level: 42 });
  assert.equal(await device.waitFor((current) => current.state.level === 42, 200), device);
  await assert.rejects(device.waitFor(() => false, 50), /waitFor timed out after 50 ms.*"level":42/s);
});

test("device: invalid options and faults throw a readable error", async () => {
  await assert.rejects(startDevice({ level: 150 }), /level must be between 0 and 100/);
  await assert.rejects(startDevice({ level: "60" }), /level must be a finite number/);
  await assert.rejects(startDevice({ plugged: "yes" }), /plugged must be true or false/);

  const device = await startDevice();
  try {
    assert.throws(() => device.fault({ type: "nope" }), /unknown fault type "nope"/);
    assert.throws(() => device.fault({ type: "timeout", count: 0 }), /count must be a positive integer/);
    assert.throws(() => device.set({ nope: 1 }), /unknown key "nope"/);
    assert.throws(() => device.set({ level: -1 }), /level must be between 0 and 100/);
    await assert.rejects(device.waitFor("nope"), /needs a predicate function/);
    await assert.rejects(device.waitFor(() => true, -1), /timeoutMs must be a finite number >= 0/);
  } finally {
    await device.close();
  }
});
