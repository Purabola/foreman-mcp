// Black-box checks for the client protocol (SPEC.md §3.3, §8.5, §12).
//
// Extreme inputs covered here: a line of 65536 bytes with no newline, a line
// that is not JSON, JSON that is not an object, an id
// that is a string, no id at all, a missing cmd, a non-string cmd, args that
// are an array/string/number, an empty cmd, 0 / -5 / 1.5 / 604800001 / "2000"
// ms, a missing ms, the target band ends 19/20 and 100/101, n 0/-1/1001/1.5
// and the ends 1/1000, every config key at and just outside its range, and 64
// connections at once. A subscriber that stops reading is driven past the
// 256-event queue.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { advance, connect, status } from "../lib/client.mjs";
import { T0, sleep } from "../lib/env.mjs";

// The six event types that are pushed to subscribers (SPEC §12.4).
const PUSHED = new Set(["phase", "mode", "topup-start", "topup-end", "device-error", "device-ok"]);

/** Start a device, a daemon and one client, all cleaned up by track(). */
async function startAll(t, { device: deviceOptions = {}, daemon: daemonOptions = {} } = {}) {
  const device = await startDevice(deviceOptions);
  const daemon = await startDaemon({ device, ...daemonOptions });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);
  return { device, daemon, client };
}

/** Write one raw line (the newline is added here) and return the next reply. */
async function rawLine(client, text) {
  client.raw(`${text}\n`);
  return client.nextReply();
}

function assertError(reply, code, field) {
  assert.equal(reply.ok, false, `expected an error reply, got ${JSON.stringify(reply)}`);
  assert.equal(reply.error?.code, code, `expected ${code}, got ${JSON.stringify(reply.error)}`);
  assert.equal(typeof reply.error.message, "string");
  assert.ok(reply.error.message.length > 0, "an error reply needs a message");
  if (field === undefined) assert.equal(reply.error.field, undefined, `expected no field, got ${JSON.stringify(reply.error)}`);
  else assert.equal(reply.error.field, field, `expected field ${field}, got ${JSON.stringify(reply.error)}`);
}

test("protocol: hello returns version 1 and the daemon name", async (t) => {
  const { client } = await startAll(t);

  const reply = await client.request("hello", { version: 1 });
  assert.equal(reply.ok, true);
  assert.equal(reply.id, 1);
  assert.deepEqual(reply.result, { version: 1, daemon: "ballast" });
  assert.deepEqual(Object.keys(reply).sort(), ["id", "ok", "result"]);
});

test("protocol: hello with another version is E_VERSION and a missing version is E_BAD_ARGS", async (t) => {
  const { client } = await startAll(t);

  assertError(await client.request("hello", { version: 2 }), "E_VERSION");
  assertError(await client.request("hello", { version: 0 }), "E_VERSION");

  for (const args of [{}, { version: "1" }, { version: 1.5 }, { version: null }]) {
    assertError(await client.request("hello", args), "E_BAD_ARGS", "version");
  }
  // The failed hellos did not break the connection.
  assert.equal((await status(client)).mode, "hold");
});

test("protocol: status answers without hello and carries exactly the fixed keys and types", async (t) => {
  const { client } = await startAll(t, { device: { level: 58, charging: true, tempC: 31.5 } });

  const result = await status(client);
  assert.deepEqual(Object.keys(result).sort(), [
    "device",
    "level",
    "mode",
    "next",
    "phase",
    "plugged",
    "target",
    "tempC",
    "warnings",
  ]);
  assert.deepEqual(Object.keys(result.device).sort(), ["failures", "lastOkAt", "ok"]);

  assert.equal(result.mode, "hold");
  assert.equal(result.phase, "holding"); // level 58 sits inside the 60 band
  assert.ok(Number.isInteger(result.target));
  assert.equal(result.target, 60);
  assert.equal(result.level, 58);
  assert.equal(result.plugged, true);
  assert.equal(result.tempC, 31.5);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.next, null); // leave is empty by default
  assert.equal(result.device.ok, true);
  assert.equal(result.device.failures, 0);
  assert.equal(result.device.lastOkAt, T0);
});

test("protocol: ten requests pipelined in one write get their replies in request order", async (t) => {
  const { client } = await startAll(t);

  const ids = Array.from({ length: 10 }, (_, index) => `pipe-${index + 1}`);
  const lines = ids.map((id, index) =>
    JSON.stringify({ id, cmd: index % 3 === 0 ? "config.get" : "status" }),
  );
  client.raw(`${lines.join("\n")}\n`);

  const replies = [];
  for (let index = 0; index < ids.length; index++) replies.push(await client.nextReply());

  assert.deepEqual(
    replies.map((reply) => reply.id),
    ids,
    "replies come back in request order",
  );
  for (const reply of replies) {
    assert.equal(reply.ok, true);
    assert.equal(typeof reply.result, "object");
  }
});

test("protocol: a slow clock.advance pipelined with cheap commands is answered first", async (t) => {
  const { client } = await startAll(t, { device: { level: 50, charging: true } });

  // One write: the slowest command first (clock.advance 20000 runs ten polls,
  // each with a real device read), then four cheap ones. Commands are handled one
  // at a time (SPEC §12.1), so the replies follow the request order; a daemon
  // that dispatches them concurrently answers the cheap commands first.
  const requests = [
    { id: "slow-advance", cmd: "clock.advance", args: { ms: 20000 } },
    { id: "then-log", cmd: "log", args: { n: 5 } },
    { id: "then-status", cmd: "status" },
    { id: "then-hello", cmd: "hello", args: { version: 1 } },
    { id: "then-config", cmd: "config.get" },
  ];
  client.raw(`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`);

  const replies = [];
  for (let index = 0; index < requests.length; index++) replies.push(await client.nextReply());

  assert.deepEqual(
    replies.map((reply) => reply.id),
    requests.map((request) => request.id),
    "replies come back in request order even when the first command is the slow one",
  );
  assert.equal(replies[0].id, "slow-advance", "the clock.advance reply comes first");
  for (const reply of replies) assert.equal(reply.ok, true);

  // Each reply belongs to its own command.
  assert.equal(replies[0].result.now, T0 + 20000);
  assert.ok(Array.isArray(replies[1].result.events), "log replies with its event list");
  assert.equal(typeof replies[2].result.phase, "string", "status replies with a status");
  assert.deepEqual(replies[3].result, { version: 1, daemon: "ballast" });
  assert.equal(replies[4].result.timezone, "UTC");
  assert.equal(replies[4].result.topupTarget, 90);
});

test("protocol: a line that is not JSON is E_PARSE with a null id and the connection stays open", async (t) => {
  const { client } = await startAll(t);

  for (const line of ["this is not json", '{"id": 1, "cmd": ', "NaN"]) {
    const reply = await rawLine(client, line);
    assert.equal(reply.ok, false);
    assert.equal(reply.id, null);
    assert.equal(reply.error.code, "E_PARSE");
  }

  const after = await status(client);
  assert.equal(after.mode, "hold");
  assert.equal(after.phase, "holding");
});

test("protocol: a line that is JSON but not an object is E_PARSE", async (t) => {
  const { client } = await startAll(t);

  for (const line of ["[1,2]", '"status"', "42", "null", "true"]) {
    const reply = await rawLine(client, line);
    assert.equal(reply.ok, false, `${line} must not be accepted`);
    assert.equal(reply.id, null);
    assert.equal(reply.error.code, "E_PARSE");
  }

  assert.equal((await status(client)).mode, "hold");
});

test("protocol: a 65536-byte line gets E_TOO_LARGE and the connection closes", async (t) => {
  const { daemon } = await startAll(t);

  const oversized = await connect(daemon.socket);
  track(t, oversized);
  oversized.raw("x".repeat(65536));

  const reply = await oversized.nextReply();
  assert.equal(reply.ok, false);
  assert.equal(reply.id, null);
  assert.equal(reply.error.code, "E_TOO_LARGE");

  const closed = await Promise.race([oversized.closed.then(() => true), sleep(3000).then(() => false)]);
  assert.equal(closed, true, "the daemon must close the connection after E_TOO_LARGE");

  // The daemon itself is unharmed: a new connection is served.
  const next = await connect(daemon.socket);
  track(t, next);
  assert.equal((await status(next)).mode, "hold");
});

test("protocol: 64 concurrent connections each get a status reply", async (t) => {
  const { daemon } = await startAll(t);

  const clients = await Promise.all(Array.from({ length: 64 }, () => connect(daemon.socket)));
  track(t, clients);

  const replies = await Promise.all(clients.map((client) => client.request("status")));
  assert.equal(replies.length, 64);
  for (const reply of replies) {
    assert.equal(reply.ok, true);
    assert.equal(typeof reply.result.phase, "string");
  }
});

test("protocol: an unknown command is E_UNKNOWN_CMD and keeps the connection open", async (t) => {
  const { client } = await startAll(t);

  assertError(await client.request("nonsense"), "E_UNKNOWN_CMD");
  assertError(await client.request(""), "E_UNKNOWN_CMD");
  assert.equal((await status(client)).mode, "hold");
});

test("protocol: a missing or non-string cmd and non-object args are E_BAD_ARGS", async (t) => {
  const { client } = await startAll(t);

  const cases = [
    [{ id: "a" }, "cmd"],
    [{ id: "b", cmd: 5 }, "cmd"],
    [{ id: "c", cmd: null }, "cmd"],
    [{ id: "d", cmd: ["status"] }, "cmd"],
    [{ id: "e", cmd: "status", args: [] }, "args"],
    [{ id: "f", cmd: "status", args: "everything" }, "args"],
    [{ id: "g", cmd: "status", args: 7 }, "args"],
  ];
  for (const [request, field] of cases) {
    const reply = await rawLine(client, JSON.stringify(request));
    assert.equal(reply.id, request.id);
    assertError(reply, "E_BAD_ARGS", field);
  }

  // args null is the same as no args, and an absent id comes back as null.
  const ok = await rawLine(client, '{"cmd":"status","args":null}');
  assert.equal(ok.ok, true);
  assert.equal(ok.id, null);
});

test("protocol: mode topup from a client is E_STATE", async (t) => {
  const { client } = await startAll(t);

  assertError(await client.request("mode", { mode: "topup" }), "E_STATE");
  assert.equal((await status(client)).mode, "hold");
});

test("protocol: a hold target outside 20-100 is E_BAD_ARGS with field target", async (t) => {
  const { client } = await startAll(t);

  for (const target of [10, 19, 60.5, 101, "70", null]) {
    assertError(await client.request("mode", { mode: "hold", target }), "E_BAD_ARGS", "target");
  }
  for (const mode of ["full", "pause"]) {
    assertError(await client.request("mode", { mode, target: 60 }), "E_BAD_ARGS", "target");
  }
  assertError(await client.request("mode", { mode: "bogus" }), "E_BAD_ARGS", "mode");

  // The two ends of the range are inside it.
  assert.deepEqual((await client.request("mode", { mode: "hold", target: 20 })).result, { mode: "hold", target: 20 });
  assert.deepEqual((await client.request("mode", { mode: "hold", target: 100 })).result, { mode: "hold", target: 100 });
});

test("protocol: config.set names the field at fault", async (t) => {
  const { client } = await startAll(t);

  for (const key of ["colour", "leave", "warnings"]) {
    assertError(await client.request("config.set", { key, value: "x" }), "E_BAD_ARGS", "key");
  }

  const badValues = [
    ["topupTarget", 49],
    ["topupTarget", 101],
    ["topupTarget", 90.5],
    ["topupTarget", "90"],
    ["minLeadMin", -1],
    ["minLeadMin", 241],
    ["minLeadMin", 15.5],
    ["defaultRatePctPerMin", 0],
    ["defaultRatePctPerMin", 10.5],
    ["defaultRatePctPerMin", "1"],
    ["timezone", ""],
    ["timezone", "Not/AZone"],
    ["timezone", 5],
  ];
  for (const [key, value] of badValues) {
    assertError(await client.request("config.set", { key, value }), "E_BAD_ARGS", "value");
  }

  // The range ends themselves are accepted, with the value echoed as a number.
  assert.deepEqual((await client.request("config.set", { key: "topupTarget", value: 50 })).result, {
    key: "topupTarget",
    value: 50,
  });
  assert.deepEqual((await client.request("config.set", { key: "topupTarget", value: 100 })).result, {
    key: "topupTarget",
    value: 100,
  });
  assert.deepEqual((await client.request("config.set", { key: "minLeadMin", value: 0 })).result, { key: "minLeadMin", value: 0 });
  assert.deepEqual((await client.request("config.set", { key: "minLeadMin", value: 240 })).result, {
    key: "minLeadMin",
    value: 240,
  });
  assert.deepEqual((await client.request("config.set", { key: "defaultRatePctPerMin", value: 10 })).result, {
    key: "defaultRatePctPerMin",
    value: 10,
  });
});

test("protocol: log n outside 1-1000 is E_BAD_ARGS with field n", async (t) => {
  const { client } = await startAll(t);

  for (const n of [0, -1, 1001, 1.5, "5", null]) {
    assertError(await client.request("log", { n }), "E_BAD_ARGS", "n");
  }

  const one = await client.request("log", { n: 1 });
  assert.equal(one.ok, true);
  assert.ok(Array.isArray(one.result.events));
  assert.equal(one.result.events.length, 1);

  const max = await client.request("log", { n: 1000 });
  assert.equal(max.ok, true);
  assert.ok(Array.isArray(max.result.events));

  const fallback = await client.request("log");
  assert.equal(fallback.ok, true, "n is optional");
  assert.ok(Array.isArray(fallback.result.events));
});

test("protocol: clock.advance ms must be a positive integer of at most seven days", async (t) => {
  const { client } = await startAll(t);

  for (const ms of [0, -5, 604800001, 1.5, "2000", null]) {
    assertError(await client.request("clock.advance", { ms }), "E_BAD_ARGS", "ms");
  }
  assertError(await client.request("clock.advance"), "E_BAD_ARGS", "ms");
  assertError(await client.request("clock.jump", { ms: 604800001 }), "E_BAD_ARGS", "ms");
  assertError(await client.request("clock.jump", { ms: 0 }), "E_BAD_ARGS", "ms");

  assert.equal(await advance(client, 2000), T0 + 2000);
  // The seven-day limit itself is inside it; clock.jump keeps it cheap.
  const jumped = await client.request("clock.jump", { ms: 604800000 });
  assert.equal(jumped.ok, true);
  assert.equal(jumped.result.now, T0 + 2000 + 604800000);
  assert.equal(await advance(client, 1), T0 + 2000 + 604800000 + 1);
});

test("protocol: clock commands need --test-clock", async (t) => {
  const { client } = await startAll(t, { daemon: { clock: null } });

  assertError(await client.request("clock.advance", { ms: 2000 }), "E_BAD_ARGS", "ms");
  assertError(await client.request("clock.jump", { ms: 2000 }), "E_BAD_ARGS", "ms");
  assert.equal((await status(client)).mode, "hold");
});

test("protocol: subscribe replies and pushes the next phase change", async (t) => {
  const { device, client } = await startAll(t, { device: { level: 50, charging: true } });

  assert.deepEqual((await client.request("subscribe")).result, { subscribed: true });
  assert.deepEqual((await client.request("subscribe")).result, { subscribed: true }, "subscribing twice is harmless");

  device.set({ level: 70 }); // 70 > 60 + 2: hold sails
  await advance(client, 2000);

  const event = await client.waitEvent((received) => received.event === "phase", 2000);
  assert.deepEqual(Object.keys(event).sort(), ["event", "phase", "prev", "t"]);
  assert.equal(event.phase, "sailing");
  assert.equal(event.prev, "charging");
  assert.equal(event.t, T0 + 2000);
});

test("protocol: a subscriber that stops reading gets one lagged line, then the 256-event queue", async (t) => {
  const { device, daemon, client: fast } = await startAll(t, { device: { level: 50, charging: true } });

  // A raw subscriber: it subscribes, then stops reading entirely.
  const slow = net.connect(daemon.socket);
  await new Promise((resolve) => slow.once("connect", resolve));
  slow.setEncoding("utf8");
  slow.on("error", () => {}); // a closed subscriber is reported by the checks below
  let text = "";
  slow.on("data", (chunk) => (text += chunk));
  slow.write(`${JSON.stringify({ id: "slow", cmd: "subscribe" })}\n`);
  for (let tries = 0; tries < 200 && !text.includes("\n"); tries++) await sleep(5);
  assert.equal(JSON.parse(text.split("\n")[0]).ok, true, "the slow subscriber must be subscribed");
  text = "";
  slow.pause();

  // Each cycle pushes device-error, phase, device-ok and phase: thousands of
  // events, well past the socket buffers and the 256-event queue.
  let worstStatusMs = 0;
  for (let cycle = 0; cycle < 1500; cycle++) {
    device.fault({ type: "garbage", count: 3 });
    const advanced = await fast.request("clock.advance", { ms: 8000 });
    assert.equal(advanced.ok, true);
    if (cycle % 100 === 0) {
      const askedAt = Date.now();
      const reply = await fast.request("status");
      worstStatusMs = Math.max(worstStatusMs, Date.now() - askedAt);
      assert.equal(reply.ok, true, "the fast client keeps getting replies while the subscriber is stalled");
    }
  }
  assert.ok(worstStatusMs < 1000, `a status reply took ${worstStatusMs} ms while a subscriber was stalled`);

  // Let the subscriber read again and wait until it has drained.
  slow.resume();
  const deadline = Date.now() + 5000;
  let seen = text.length;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(20);
    if (text.length !== seen) {
      seen = text.length;
      quietSince = Date.now();
    } else if (Date.now() - quietSince > 250) break;
  }
  slow.destroy();

  const lines = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
  const lagged = lines.filter((line) => line.event === "lagged");
  assert.equal(lagged.length, 1, `expected exactly one lagged line, got ${JSON.stringify(lagged)}`);
  assert.deepEqual(Object.keys(lagged[0]).sort(), ["dropped", "event"]);
  assert.ok(lagged[0].dropped > 0, "the lagged line reports how many events were dropped");

  const queued = lines.slice(lines.indexOf(lagged[0]) + 1);
  assert.ok(queued.length > 0, "the queue is flushed after the lagged line");
  assert.ok(queued.length <= 256, `at most 256 events may be queued, got ${queued.length}`);
  for (const event of queued) assert.ok(PUSHED.has(event.event), `unexpected pushed event ${JSON.stringify(event)}`);

  const finalStatus = await status(fast);
  assert.equal(typeof finalStatus.phase, "string", "the fast client still works afterwards");
});
