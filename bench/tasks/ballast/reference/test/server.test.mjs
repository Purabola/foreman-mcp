// Unit tests for dist/server.js: the §12 client protocol — framing, error
// codes, reply order, the 65536-byte line limit, 64 concurrent clients, pushed
// events and the §12.4 slow-subscriber rule (256-event queue + one `lagged`
// line).
//
// Extreme inputs covered here: empty lines, CRLF, a line of exactly 65535 bytes
// (accepted) and 65536 bytes (E_TOO_LARGE, also with and without a newline),
// non-object JSON values, non-string `cmd`, non-object `args`, a missing `id`,
// a subscriber whose socket is never read, and a subscriber that disconnects.

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { createServer, serialize } from "../dist/server.js";

const T0 = 1797163200000;

/** §12.1: the line limit. */
const MAX_LINE_BYTES = 65536;
/** §12.4: the per-subscriber event queue. */
const MAX_QUEUED_EVENTS = 256;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A padded but valid request line of exactly `bytes` bytes (§12.1 boundary). */
const PAD_HEAD = '{"id":1,"cmd":"echo","args":{"pad":"';
const PAD_TAIL = '"}}';

function paddedRequest(bytes) {
  return PAD_HEAD + "a".repeat(bytes - PAD_HEAD.length - PAD_TAIL.length) + PAD_TAIL;
}

function defaultCommands(extra = {}) {
  return {
    status: () => ({ ok: true, result: { phase: "holding" } }),
    echo: (request) => ({ ok: true, result: { args: request.args, echo: request.id } }),
    slow: async (request) => {
      await sleep(25);
      return { ok: true, result: { slow: request.args.n } };
    },
    subscribe: (_request, context) => {
      context.subscribe();
      return { ok: true, result: { subscribed: true } };
    },
    ...extra,
  };
}

/** Starts a server on a short temp socket path; everything is torn down by `t.after`. */
async function startServer(t, commands = defaultCommands()) {
  const dir = await mkdtemp("/tmp/bl-srv-");
  const socketPath = join(dir, "s.sock");
  const server = await createServer({ socketPath, commands });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, socketPath, server };
}

/** A tiny line client: `next()` yields the next parsed JSON line. */
function connectClient(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const lines = [];
    const waiters = [];
    let buffer = "";
    let resolveClosed;
    const closed = new Promise((done) => {
      resolveClosed = done;
    });

    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          value = { unparsable: line };
        }
        const waiter = waiters.shift();
        if (waiter === undefined) lines.push(value);
        else waiter.resolve(value);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const waiter of waiters.splice(0)) waiter.reject(new Error("connection closed"));
      resolveClosed();
    });
    socket.on("connect", () => {
      resolve({
        socket,
        write: (text) => socket.write(text),
        send: (request) => socket.write(`${JSON.stringify(request)}\n`),
        next(timeoutMs = 3000) {
          if (lines.length > 0) return Promise.resolve(lines.shift());
          return new Promise((resolveNext, rejectNext) => {
            const timer = setTimeout(
              () => rejectNext(new Error("timed out waiting for a reply line")),
              timeoutMs,
            );
            waiters.push({
              resolve: (value) => {
                clearTimeout(timer);
                resolveNext(value);
              },
              reject: (error) => {
                clearTimeout(timer);
                rejectNext(error);
              },
            });
          });
        },
        get buffered() {
          return lines.length;
        },
        closed,
        close: () => socket.destroy(),
      });
    });
    socket.on("error", reject);
  });
}

test("pipelined requests in one write are answered in order", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write(
    '{"id":1,"cmd":"echo","args":{"n":1}}\n' +
      '{"id":2,"cmd":"echo","args":{"n":2}}\n' +
      '{"id":3,"cmd":"echo","args":{"n":3}}\n',
  );

  for (const n of [1, 2, 3]) {
    const reply = await client.next();
    assert.equal(reply.ok, true);
    assert.equal(reply.id, n);
    assert.deepEqual(reply.result.args, { n });
  }
});

test("pipelined replies keep their order when a handler is slow", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write(
    '{"id":1,"cmd":"slow","args":{"n":1}}\n' +
      '{"id":2,"cmd":"echo","args":{"n":2}}\n' +
      '{"id":3,"cmd":"slow","args":{"n":3}}\n',
  );

  const first = await client.next();
  const second = await client.next();
  const third = await client.next();
  assert.deepEqual(
    [first.id, second.id, third.id],
    [1, 2, 3],
    "a slow async handler must not let a later request overtake it",
  );
  assert.equal(first.result.slow, 1);
  assert.equal(third.result.slow, 3);
});

test("E_PARSE has id null and keeps the connection open", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write("this is not json\n");
  const parseReply = await client.next();
  assert.equal(parseReply.id, null);
  assert.equal(parseReply.ok, false);
  assert.equal(parseReply.error.code, "E_PARSE");

  client.send({ id: 7, cmd: "status" });
  const reply = await client.next();
  assert.equal(reply.ok, true);
  assert.equal(reply.id, 7, "the same connection still answers after E_PARSE");
});

test("a non-object JSON line is E_PARSE with id null", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  for (const line of ["[1,2,3]", '"hello"', "null", "42", "true"]) {
    client.write(`${line}\n`);
    const reply = await client.next();
    assert.equal(reply.id, null, `line ${line}`);
    assert.equal(reply.ok, false, `line ${line}`);
    assert.equal(reply.error.code, "E_PARSE", `line ${line}`);
  }

  client.send({ id: 1, cmd: "status" });
  assert.equal((await client.next()).ok, true);
});

test("empty lines are ignored and get no reply", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write("\n\n\r\n\n");
  await sleep(80);
  assert.equal(client.buffered, 0, "empty lines must not produce a reply");

  client.send({ id: 9, cmd: "status" });
  const reply = await client.next();
  assert.equal(reply.id, 9, "the connection is still in step after empty lines");
});

test("a trailing carriage return is stripped", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write('{"id":4,"cmd":"status"}\r\n');
  const reply = await client.next();
  assert.equal(reply.ok, true);
  assert.equal(reply.id, 4);
});

test("a request without id gets a reply with id null", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write('{"cmd":"status"}\n');
  const reply = await client.next();
  assert.equal(reply.ok, true);
  assert.equal(reply.id, null);
});

test("any JSON value is echoed as the id", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write('{"id":{"a":[1,2]},"cmd":"status"}\n');
  assert.deepEqual((await client.next()).id, { a: [1, 2] });

  client.write('{"id":"seven","cmd":"status"}\n');
  assert.equal((await client.next()).id, "seven");
});

test("a missing or non-string cmd is E_BAD_ARGS with field cmd", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  for (const line of ['{"id":5,"cmd":42}', '{"id":5}', '{"id":5,"cmd":null}']) {
    client.write(`${line}\n`);
    const reply = await client.next();
    assert.equal(reply.id, 5, line);
    assert.equal(reply.ok, false, line);
    assert.equal(reply.error.code, "E_BAD_ARGS", line);
    assert.equal(reply.error.field, "cmd", line);
  }
});

test("a non-object args is E_BAD_ARGS with field args", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  for (const args of ["[1,2]", '"x"', "3", "true"]) {
    client.send({ id: 6, cmd: "status", args });
    const reply = await client.next();
    assert.equal(reply.error.code, "E_BAD_ARGS", `args ${args}`);
    assert.equal(reply.error.field, "args", `args ${args}`);
  }

  // args absent or null is the same as {} and is accepted.
  client.write('{"id":6,"cmd":"echo"}\n');
  assert.deepEqual((await client.next()).result.args, {});
  client.write('{"id":6,"cmd":"echo","args":null}\n');
  assert.deepEqual((await client.next()).result.args, {});
});

test("an unknown command is E_UNKNOWN_CMD", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  for (const cmd of ["nope", "toString", "__proto__", ""]) {
    client.send({ id: 8, cmd });
    const reply = await client.next();
    assert.equal(reply.ok, false, cmd);
    assert.equal(reply.error.code, "E_UNKNOWN_CMD", cmd);
    assert.equal(reply.id, 8, cmd);
  }
});

test("a line of exactly 65535 bytes is accepted, 65536 is E_TOO_LARGE", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  const fits = paddedRequest(MAX_LINE_BYTES - 1);
  assert.equal(Buffer.byteLength(fits), MAX_LINE_BYTES - 1);
  client.write(`${fits}\n`);
  const reply = await client.next();
  assert.equal(reply.ok, true, "65535 bytes is under the §12.1 limit");
  assert.equal(reply.result.args.pad.length, MAX_LINE_BYTES - 1 - PAD_HEAD.length - PAD_TAIL.length);

  const tooLong = paddedRequest(MAX_LINE_BYTES);
  assert.equal(Buffer.byteLength(tooLong), MAX_LINE_BYTES);
  client.write(`${tooLong}\n`);
  const tooLarge = await client.next();
  assert.equal(tooLarge.id, null);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, "E_TOO_LARGE");
  await client.closed;
});

test("65536 bytes without a newline is E_TOO_LARGE and closes the connection", async (t) => {
  const { socketPath } = await startServer(t);
  const client = await connectClient(socketPath);

  client.write("x".repeat(MAX_LINE_BYTES));
  const reply = await client.next();
  assert.equal(reply.id, null);
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, "E_TOO_LARGE");
  await client.closed;

  // The server keeps serving other clients after one oversized line.
  const other = await connectClient(socketPath);
  other.send({ id: 1, cmd: "status" });
  assert.equal((await other.next()).ok, true);
});

test("64 concurrent clients are all served", async (t) => {
  const { socketPath } = await startServer(t);
  const clients = await Promise.all(
    Array.from({ length: 64 }, () => connectClient(socketPath)),
  );
  await Promise.all(
    clients.map(async (client, index) => {
      client.send({ id: index, cmd: "status" });
      const reply = await client.next(5000);
      assert.equal(reply.ok, true, `client ${index}`);
      assert.equal(reply.id, index);
    }),
  );
  for (const client of clients) client.close();
});

test("subscribe replies {subscribed: true} twice and pushes only after it", async (t) => {
  const { socketPath, server } = await startServer(t);
  const client = await connectClient(socketPath);

  const event = { type: "phase", phase: "charging", prev: "holding", t: T0 };

  server.pushEvent(event);
  await sleep(30);
  assert.equal(client.buffered, 0, "a connection that has not subscribed gets no events");

  client.send({ id: 1, cmd: "subscribe" });
  assert.deepEqual((await client.next()).result, { subscribed: true });
  client.send({ id: 2, cmd: "subscribe" });
  assert.deepEqual((await client.next()).result, { subscribed: true });

  server.pushEvent(event);
  const pushed = await client.next();
  assert.deepEqual(pushed, {
    event: "phase",
    phase: "charging",
    prev: "holding",
    t: T0,
  });
});

test("only the six §12.4 event types are pushed", async (t) => {
  const { socketPath, server } = await startServer(t);
  const client = await connectClient(socketPath);
  client.send({ id: 1, cmd: "subscribe" });
  await client.next();

  const notPushed = [
    { type: "skipped", leaveAt: 1, t: T0 },
    { type: "missed", leaveAt: 1, t: T0 },
    { type: "config", key: "topupTarget", value: 85, t: T0 },
    { type: "warning", code: "corrupt-file", file: "config.json", t: T0 },
  ];
  for (const event of notPushed) server.pushEvent(event);
  await sleep(50);
  assert.equal(client.buffered, 0, "skipped/missed/config/warning are not pushed");

  const pushed = [
    { type: "phase", phase: "holding", prev: "charging", t: T0 },
    { type: "mode", mode: "full", prev: "hold", t: T0 },
    { type: "topup-start", leaveAt: 1, startAt: 2, t: T0 },
    { type: "topup-end", leaveAt: 1, reason: "leave", t: T0 },
    { type: "device-error", reason: "timeout", t: T0 },
    { type: "device-ok", t: T0 },
  ];
  for (const event of pushed) server.pushEvent(event);
  for (const event of pushed) {
    const line = await client.next();
    const expected = { event: event.type, ...event };
    delete expected.type;
    assert.deepEqual(line, expected);
  }
});

test("an event can land between a request and its reply", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { socketPath, server } = await startServer(
    t,
    defaultCommands({
      wait: async () => {
        await gate;
        return { ok: true, result: { done: true } };
      },
    }),
  );
  const client = await connectClient(socketPath);
  client.send({ id: 1, cmd: "subscribe" });
  await client.next();

  client.send({ id: 2, cmd: "wait" });
  await sleep(20);
  server.pushEvent({ type: "phase", phase: "sailing", prev: "holding", t: T0 });
  release();

  const first = await client.next();
  const second = await client.next();
  assert.equal(first.event, "phase", "the event happened before the reply was produced");
  assert.deepEqual(second, { id: 2, ok: true, result: { done: true } });
});

test("a subscriber that never reads cannot block another client", async (t) => {
  const { socketPath, server } = await startServer(t);
  const slow = await connectClient(socketPath);
  slow.send({ id: 1, cmd: "subscribe" });
  await slow.next();
  slow.socket.pause();

  const total = 20000;
  for (let index = 1; index <= total; index += 1) {
    server.pushEvent({ type: "phase", phase: "charging", prev: "holding", t: index });
  }

  // While the subscriber's queue is full, another client is still served.
  const other = await connectClient(socketPath);
  const startedAt = Date.now();
  other.send({ id: 1, cmd: "status" });
  assert.equal((await other.next(2000)).ok, true);
  assert.ok(Date.now() - startedAt < 2000, "a slow subscriber must not stall another client");

  // Now let the subscriber read: one lagged line, then exactly the queue.
  slow.socket.resume();
  const received = [];
  for (;;) {
    const line = await slow.next(5000);
    received.push(line);
    if (line.event !== "lagged" && line.t === total) break;
  }

  const lagged = received.filter((line) => line.event === "lagged");
  assert.equal(lagged.length, 1, "a subscriber gets exactly one lagged line per backlog");
  const delivered = received.filter((line) => line.event !== "lagged");
  assert.equal(
    lagged[0].dropped,
    total - delivered.length,
    "dropped counts the events that never reached the subscriber",
  );

  const laggedAt = received.indexOf(lagged[0]);
  const before = received.slice(0, laggedAt);
  const after = received.slice(laggedAt + 1);
  assert.equal(after.length, MAX_QUEUED_EVENTS, "the queue keeps exactly 256 events");

  for (let index = 0; index < before.length; index += 1) {
    assert.equal(before[index].t, index + 1, "the written prefix is in order");
  }
  const firstAfter = after[0].t;
  assert.equal(firstAfter, total - after.length + 1, "the queued suffix starts after the gap");
  for (let index = 0; index < after.length; index += 1) {
    assert.equal(after[index].t, firstAfter + index, "the queued suffix is in order");
  }
  assert.equal(after.at(-1).t, total, "the newest event always survives");
});

test("a subscriber that keeps up never sees a lagged line", async (t) => {
  const { socketPath, server } = await startServer(t);
  const client = await connectClient(socketPath);
  client.send({ id: 1, cmd: "subscribe" });
  await client.next();

  for (let index = 1; index <= 300; index += 1) {
    server.pushEvent({ type: "phase", phase: "charging", prev: "holding", t: index });
    const line = await client.next();
    assert.equal(line.event, "phase");
    assert.equal(line.t, index);
  }
  assert.equal(client.buffered, 0);
});

test("commands from all connections are handled one at a time", async (t) => {
  let active = 0;
  let peak = 0;
  const { socketPath } = await startServer(
    t,
    defaultCommands({
      slow: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(20);
        active -= 1;
        return { ok: true, result: { done: true } };
      },
    }),
  );
  const one = await connectClient(socketPath);
  const two = await connectClient(socketPath);

  one.send({ id: 1, cmd: "slow" });
  two.send({ id: 2, cmd: "slow" });
  assert.equal((await one.next()).ok, true);
  assert.equal((await two.next()).ok, true);
  assert.equal(peak, 1, "two handlers must never run at the same time");
});

test("serialize runs tasks in call order, one at a time, and survives a throw", async () => {
  const order = [];
  const first = serialize(async () => {
    order.push("first:start");
    await sleep(20);
    order.push("first:end");
    return "first";
  });
  const second = serialize(async () => {
    order.push("second");
    throw new Error("boom");
  });
  const third = serialize(() => {
    order.push("third");
    return 3;
  });

  assert.equal(await first, "first");
  await assert.rejects(second, /boom/);
  assert.equal(await third, 3, "a rejected task must not break the queue");
  assert.deepEqual(order, ["first:start", "first:end", "second", "third"]);
});

test("a subscriber that disconnects is dropped silently", async (t) => {
  const { socketPath, server } = await startServer(t);
  const gone = await connectClient(socketPath);
  gone.send({ id: 1, cmd: "subscribe" });
  await gone.next();
  gone.socket.destroy();
  await gone.closed;

  server.pushEvent({ type: "phase", phase: "charging", prev: "holding", t: T0 });

  const other = await connectClient(socketPath);
  other.send({ id: 1, cmd: "status" });
  assert.equal((await other.next()).ok, true);
});
