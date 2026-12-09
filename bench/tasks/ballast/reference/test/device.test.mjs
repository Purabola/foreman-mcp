// Unit tests for dist/device.js: the §5 JSON-lines protocol, the §6.2 bad
// reading classification, §6.3 staleness on an injected clock, reply-id
// matching, the real-time timeout, reconnect and the control commands.
//
// The fake device lives in this file: it is a tiny in-process UNIX socket server
// whose reply for each request is chosen by `device.handler`, so each test can
// inject exactly one kind of fault.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createCore } from "../dist/core.js";
import {
  closeDevice,
  ensureConnection,
  readDevice,
  sendControl,
} from "../dist/device.js";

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

// ---------------------------------------------------------------------------
// The in-process fake device
// ---------------------------------------------------------------------------

/**
 * Starts a fake device on a fresh socket.
 *
 * `options.handler(req, socket, device)` may answer one request itself:
 *   - return `false` after writing (or deliberately not writing) a reply,
 *   - return a raw reply line (a string, no `\n` needed),
 *   - return a reply object, which is written as one JSON line,
 *   - return `{ close: true }` to destroy the connection,
 *   - return `undefined` to use the well-behaved default.
 * `options.onConnection(socket, device)` runs when a client connects.
 */
async function startDevice(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-dev-"));
  const sock = path.join(dir, "dev.sock");
  const device = {
    sock,
    requests: [],
    connections: 0,
    closes: 0,
    handler: options.handler ?? null,
    seq: 0,
    fixedSeq: null,
    level: 60,
    raw: 58,
    plugged: true,
    charging: true,
    adapter: true,
    tempC: 30,
    adapterW: 60,
    currentMa: 0,
  };
  device.reading = () => {
    if (device.fixedSeq === null) device.seq += 1;
    return {
      seq: device.fixedSeq === null ? device.seq : device.fixedSeq,
      level: device.level,
      raw: device.raw,
      plugged: device.plugged,
      charging: device.charging,
      adapter: device.adapter,
      tempC: device.tempC,
      adapterW: device.adapterW,
      currentMa: device.currentMa,
    };
  };
  device.ops = () => device.requests.map((request) => request.op);

  const sockets = new Set();
  const server = net.createServer((socket) => {
    device.connections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      device.closes += 1;
      sockets.delete(socket);
    });
    socket.on("error", () => {});
    if (options.onConnection) options.onConnection(socket, device);
    socket.setEncoding("utf8");
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += chunk;
      let index;
      while ((index = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        if (line.trim() === "") continue;
        const request = JSON.parse(line);
        device.requests.push(request);
        const handled =
          device.handler === null
            ? undefined
            : device.handler(request, socket, device);
        if (handled === false) continue;
        if (handled !== undefined) {
          if (handled.close) {
            socket.destroy();
          } else if (typeof handled === "string") {
            socket.write(`${handled}\n`);
          } else {
            socket.write(`${JSON.stringify(handled)}\n`);
          }
          continue;
        }
        if (request.op === "read") {
          socket.write(
            `${JSON.stringify({ id: request.id, ok: true, ...device.reading() })}\n`,
          );
        } else if (request.op === "charge" || request.op === "adapter") {
          if (request.op === "charge") device.charging = request.on;
          else device.adapter = request.on;
          socket.write(`${JSON.stringify({ id: request.id, ok: true })}\n`);
        } else {
          socket.write(`${JSON.stringify({ id: request.id, ok: false })}\n`);
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, () => resolve());
  });

  device.stop = async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    try {
      fs.unlinkSync(sock);
    } catch {
      // already gone
    }
  };

  t.after(async () => {
    await device.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return device;
}

function makeCore(t, devicePath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-core-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.after(() => closeDevice(null));
  return createCore({
    now: T0,
    testClock: true,
    socketPath: path.join(dir, "client.sock"),
    stateDir: dir,
    devicePath,
    config: CONFIG,
    state: STATE,
    warnings: [],
    emit: () => {},
  });
}

// ---------------------------------------------------------------------------
// Good readings and reply matching
// ---------------------------------------------------------------------------

test("a good read is returned and records seq and seqSince", async (t) => {
  const device = await startDevice(t);
  const core = makeCore(t, device.sock);

  assert.equal(await ensureConnection(core), true);
  const result = await readDevice(core);
  assert.deepEqual(result, {
    ok: true,
    reading: {
      seq: 1,
      level: 60,
      raw: 58,
      plugged: true,
      charging: true,
      adapter: true,
      tempC: 30,
      adapterW: 60,
      currentMa: 0,
    },
  });
  assert.equal(core.lastSeq, 1);
  assert.equal(core.seqSince, T0);
  assert.deepEqual(device.ops(), ["read"]);
});

test("a reply whose id does not match is discarded and the request keeps waiting", async (t) => {
  const device = await startDevice(t, {
    handler(request, socket) {
      if (request.op !== "read") return undefined;
      const good = { id: request.id, ok: true, ...device.reading() };
      // A stale reply to an earlier request first, then the real one.
      socket.write(
        `${JSON.stringify({ id: request.id + 1000, ok: true, seq: 999, level: 10, raw: 10, plugged: false, charging: false, adapter: false, tempC: 20, adapterW: 0, currentMa: 0 })}\n`,
      );
      setTimeout(() => socket.write(`${JSON.stringify(good)}\n`), 20);
      return false;
    },
  });
  const core = makeCore(t, device.sock);

  const started = Date.now();
  const result = await readDevice(core);
  assert.equal(result.ok, true);
  assert.equal(result.reading.seq, 1);
  assert.equal(result.reading.level, 60);
  assert.ok(Date.now() - started < 450, "did not wait for the 500 ms timeout");
  assert.equal(core.lastSeq, 1);
});

test("an unsolicited line when nothing is in flight is discarded", async (t) => {
  const device = await startDevice(t, {
    onConnection(socket) {
      socket.write(`{"id":999,"ok":true,"seq":999,"level":1,"raw":1,"plugged":false,"charging":false,"adapter":false,"tempC":1,"adapterW":0,"currentMa":0}\n`);
    },
  });
  const core = makeCore(t, device.sock);
  const result = await readDevice(core);
  assert.equal(result.ok, true);
  assert.equal(result.reading.seq, 1);
});

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition was not met in time");
}

// ---------------------------------------------------------------------------
// §6.2 bad readings, in table order
// ---------------------------------------------------------------------------

test("a line that is not JSON is a parse failure", async (t) => {
  const device = await startDevice(t, {
    handler: () => "{not json",
  });
  const core = makeCore(t, device.sock);
  assert.deepEqual(await readDevice(core), { ok: false, reason: "parse" });
});

test("ok:false is a reply failure", async (t) => {
  const device = await startDevice(t, {
    handler: (request) => ({ id: request.id, ok: false }),
  });
  const core = makeCore(t, device.sock);
  assert.deepEqual(await readDevice(core), { ok: false, reason: "reply" });
});

test("a missing or mistyped field, a bad level or a bad tempC is a field failure", async (t) => {
  const base = {
    seq: 1,
    level: 60,
    raw: 58,
    plugged: true,
    charging: true,
    adapter: true,
    tempC: 30,
    adapterW: 60,
    currentMa: 0,
  };
  const cases = [
    ["ok missing", (id) => ({ id, ...base })],
    ["ok not true", (id) => ({ id, ok: "true", ...base })],
    ["seq missing", (id) => ({ id, ok: true, ...omit(base, "seq") })],
    ["seq not an integer", (id) => ({ id, ok: true, ...base, seq: 1.5 })],
    ["level as a string", (id) => ({ id, ok: true, ...base, level: "60" })],
    ["level above 100", (id) => ({ id, ok: true, ...base, level: 150 })],
    ["level below 0", (id) => ({ id, ok: true, ...base, level: -1 })],
    ["level not an integer", (id) => ({ id, ok: true, ...base, level: 58.5 })],
    ["level missing", (id) => ({ id, ok: true, ...omit(base, "level") })],
    ["raw missing", (id) => ({ id, ok: true, ...omit(base, "raw") })],
    ["plugged missing", (id) => ({ id, ok: true, ...omit(base, "plugged") })],
    ["plugged mistyped", (id) => ({ id, ok: true, ...base, plugged: "yes" })],
    ["charging mistyped", (id) => ({ id, ok: true, ...base, charging: 1 })],
    ["adapter missing", (id) => ({ id, ok: true, ...omit(base, "adapter") })],
    ["tempC null", (id) => ({ id, ok: true, ...base, tempC: null })],
    ["tempC missing", (id) => ({ id, ok: true, ...omit(base, "tempC") })],
    ["adapterW missing", (id) => ({ id, ok: true, ...omit(base, "adapterW") })],
    ["currentMa mistyped", (id) => ({ id, ok: true, ...base, currentMa: "-120" })],
  ];
  for (const [name, build] of cases) {
    const device = await startDevice(t, {
      handler: (request) => build(request.id),
    });
    const core = makeCore(t, device.sock);
    assert.deepEqual(
      await readDevice(core),
      { ok: false, reason: "field" },
      name,
    );
  }
});

function omit(object, key) {
  const copy = { ...object };
  delete copy[key];
  return copy;
}

// ---------------------------------------------------------------------------
// Timeout, close and reconnect (§6.2, §6.1)
// ---------------------------------------------------------------------------

test("no reply within 500 ms is a timeout and closes the connection", async (t) => {
  const device = await startDevice(t, {
    handler(request, socket, device) {
      if (request.op !== "read") return undefined;
      // A late line, well after the daemon has given up.
      setTimeout(() => {
        try {
          socket.write(`${JSON.stringify({ id: request.id, ok: true, ...device.reading() })}\n`);
        } catch {
          // the daemon already closed the socket
        }
      }, 700);
      return false;
    },
  });
  const core = makeCore(t, device.sock);

  const started = Date.now();
  assert.deepEqual(await readDevice(core), { ok: false, reason: "timeout" });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 450 && elapsed < 1500, `timeout took ${elapsed} ms`);
  await waitUntil(() => device.closes === 1);
  assert.equal(device.closes, 1, "the daemon closed the device connection");

  // The next read reconnects; the late line of the first connection is gone.
  device.handler = null;
  const again = await readDevice(core);
  assert.equal(again.ok, true);
  assert.equal(device.connections, 2);
});

test("a connection closed before a complete line is a connect failure", async (t) => {
  const device = await startDevice(t, {
    handler: (request) => (request.op === "read" ? { close: true } : undefined),
  });
  const core = makeCore(t, device.sock);
  assert.deepEqual(await readDevice(core), { ok: false, reason: "connect" });
  await waitUntil(() => device.closes === 1);

  device.handler = null;
  const again = await readDevice(core);
  assert.equal(again.ok, true);
  assert.equal(device.connections, 2);
});

test("a missing device socket is a connect failure", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bl-gone-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = makeCore(t, path.join(dir, "missing.sock"));

  assert.equal(await ensureConnection(core), false);
  assert.deepEqual(await readDevice(core), { ok: false, reason: "connect" });
});

test("a refused device socket is a connect failure until it listens again", async (t) => {
  const device = await startDevice(t);
  const core = makeCore(t, device.sock);
  await device.stop();

  assert.deepEqual(await readDevice(core), { ok: false, reason: "connect" });
});

// ---------------------------------------------------------------------------
// Staleness on the injected clock (§6.3)
// ---------------------------------------------------------------------------

test("an unchanged seq is good for 10 s of clock time and stale from 10 s on", async (t) => {
  const device = await startDevice(t);
  device.fixedSeq = 5;
  const core = makeCore(t, device.sock);

  const first = await readDevice(core);
  assert.equal(first.ok, true);
  assert.equal(core.lastSeq, 5);
  assert.equal(core.seqSince, T0);

  core.now = T0 + 9999;
  const early = await readDevice(core);
  assert.equal(early.ok, true, "just under 10 s is still good");
  assert.equal(core.seqSince, T0, "seqSince is not moved by an unchanged seq");

  core.now = T0 + 10000;
  assert.deepEqual(await readDevice(core), { ok: false, reason: "stale" });
  assert.equal(core.lastSeq, 5);
  assert.equal(core.seqSince, T0);

  // Any change of seq, even a lower one, starts a new sequence.
  device.fixedSeq = 4;
  core.now = T0 + 11000;
  const changed = await readDevice(core);
  assert.equal(changed.ok, true);
  assert.equal(core.seqSince, T0 + 11000);

  core.now = T0 + 21000;
  assert.deepEqual(await readDevice(core), { ok: false, reason: "stale" });
});

// ---------------------------------------------------------------------------
// Control commands (§5, §8.2)
// ---------------------------------------------------------------------------

test("sendControl reports true only for an ok reply and uses rising ids", async (t) => {
  const device = await startDevice(t);
  const core = makeCore(t, device.sock);

  assert.equal(await sendControl(core, "charge", false), true);
  assert.equal(await sendControl(core, "adapter", false), true);
  assert.equal(device.charging, false);
  assert.equal(device.adapter, false);
  assert.deepEqual(
    device.requests.map(({ op, on }) => ({ op, on })),
    [
      { op: "charge", on: false },
      { op: "adapter", on: false },
    ],
  );
  const ids = device.requests.map((request) => request.id);
  assert.equal(ids[1], ids[0] + 1, "ids rise by one per request");

  device.handler = (request) =>
    request.op === "read" ? undefined : { id: request.id, ok: false };
  assert.equal(await sendControl(core, "charge", true), false);
});

test("a control command that times out returns false and drops the connection", async (t) => {
  const device = await startDevice(t, {
    handler: (request) => (request.op === "read" ? undefined : false),
  });
  const core = makeCore(t, device.sock);

  const started = Date.now();
  assert.equal(await sendControl(core, "adapter", true), false);
  assert.ok(Date.now() - started >= 450);
  await waitUntil(() => device.closes === 1);

  device.handler = null;
  assert.equal(await sendControl(core, "adapter", true), true);
  assert.equal(device.connections, 2);
});
