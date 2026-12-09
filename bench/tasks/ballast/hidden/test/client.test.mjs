// The client helper, against a fake server written here (no Ballast build).
//
// Covers: pipelined requests matched in order, replies joined in one TCP
// write, an error reply, pushed events, a line that is not JSON, a wait that
// times out, raw writes, close, and the small convenience wrappers.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { advance, connect, jump, readEvents, readJson, status } from "../lib/client.mjs";
import { tmpDir } from "../lib/env.mjs";

function startFakeServer(t, onRequest) {
  const dir = tmpDir();
  const path = join(dir, "s.sock");
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          socket.write("{not json\n");
          continue;
        }
        const answer = onRequest(request, socket);
        if (answer === undefined || answer === null) continue;
        for (const reply of [answer].flat()) socket.write(`${typeof reply === "string" ? reply : JSON.stringify(reply)}\n`);
      }
    });
  });

  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return new Promise((resolve) => server.listen(path, () => resolve(path)));
}

test("client: pipelined requests are matched in order, joined replies included", async (t) => {
  const path = await startFakeServer(t, (request) => ({ id: request.id, ok: true, result: { n: request.id } }));
  const client = await connect(path);
  t.after(() => client.close());

  const replies = await Promise.all([
    client.request("status"),
    client.request("status"),
    client.request("status"),
  ]);
  assert.deepEqual(
    replies.map((reply) => reply.result.n),
    [1, 2, 3],
  );
  assert.deepEqual(
    replies.map((reply) => reply.id),
    [1, 2, 3],
  );
});

test("client: an error reply resolves normally, not as a rejection", async (t) => {
  const path = await startFakeServer(t, (request) => ({
    id: request.id,
    ok: false,
    error: { code: "E_BAD_ARGS", message: "nope", field: "ms" },
  }));
  const client = await connect(path);
  t.after(() => client.close());

  const reply = await client.request("clock.advance", { ms: -1 });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, "E_BAD_ARGS");
});

test("client: the request line carries id, cmd and args only when given", async (t) => {
  const seen = [];
  const path = await startFakeServer(t, (request) => {
    seen.push(request);
    return { id: request.id, ok: true, result: {} };
  });
  const client = await connect(path);
  t.after(() => client.close());

  await client.request("status");
  await client.request("mode", { mode: "hold" });
  assert.deepEqual(seen[0], { id: 1, cmd: "status" });
  assert.deepEqual(seen[1], { id: 2, cmd: "mode", args: { mode: "hold" } });
});

test("client: pushed events are collected and waitEvent finds one", async (t) => {
  const path = await startFakeServer(t, (request, socket) => {
    if (request.cmd === "subscribe") {
      // An event between the request and its reply, as §12.1 allows.
      socket.write(`${JSON.stringify({ event: "phase", phase: "holding", prev: "charging", t: 1 })}\n`);
      return { id: request.id, ok: true, result: { subscribed: true } };
    }
    return { id: request.id, ok: true, result: {} };
  });
  const client = await connect(path);
  t.after(() => client.close());

  const subscribed = await client.request("subscribe");
  assert.equal(subscribed.result.subscribed, true);
  assert.equal(client.events.length, 1);
  assert.equal(client.events[0].event, "phase");

  const event = await client.waitEvent((candidate) => candidate.event === "phase", 100);
  assert.equal(event.phase, "holding");
  // The same event is claimed only once.
  await assert.rejects(client.waitEvent((candidate) => candidate.event === "phase", 50), /waitEvent timed out/);
});

test("client: a line that is not JSON resolves as a parse error", async (t) => {
  const path = await startFakeServer(t, () => null);
  const client = await connect(path);
  t.after(() => client.close());

  client.raw("{oops\n");
  const reply = await client.nextReply();
  // The fake server answers an unparseable line with "{not json".
  assert.deepEqual(reply, { parseError: true, line: "{not json" });
});

test("client: waitEvent rejects after the timeout and lists the events", async (t) => {
  const path = await startFakeServer(t, (request) => ({ id: request.id, ok: true, result: {} }));
  const client = await connect(path);
  t.after(() => client.close());

  await assert.rejects(client.waitEvent(() => false, 60), /waitEvent timed out after 60 ms; events so far: \[\]/);
  await assert.rejects(client.waitEvent("not a function", 10), /needs a predicate function/);
});

test("client: close ends the connection and resolves closed", async (t) => {
  const path = await startFakeServer(t, (request) => ({ id: request.id, ok: true, result: {} }));
  const client = await connect(path);
  await client.close();

  const info = await client.closed;
  assert.equal(client.destroyed, true);
  assert.ok(info === undefined || typeof info === "object");
});

test("client: advance, jump and status unwrap the result and throw on errors", async (t) => {
  const path = await startFakeServer(t, (request) => {
    if (request.args?.ms === 0) {
      return { id: request.id, ok: false, error: { code: "E_BAD_ARGS", message: "ms", field: "ms" } };
    }
    if (request.cmd === "clock.advance") return { id: request.id, ok: true, result: { now: 7 } };
    if (request.cmd === "clock.jump") return { id: request.id, ok: true, result: { now: 9 } };
    return { id: request.id, ok: true, result: { phase: "holding" } };
  });
  const client = await connect(path);
  t.after(() => client.close());

  assert.equal(await advance(client, 5000), 7);
  assert.equal(await jump(client, 5000), 9);
  assert.deepEqual(await status(client), { phase: "holding" });
  await assert.rejects(advance(client, 0), /E_BAD_ARGS/);
});

test("client: readEvents and readJson read the state directory", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readEvents(dir), []);
  fs.writeFileSync(
    join(dir, "events.jsonl"),
    '{"t":1,"type":"phase","phase":"holding","prev":"charging"}\n\n{"t":2,"type":"device-ok"}\n',
  );
  assert.deepEqual(readEvents(dir), [
    { t: 1, type: "phase", phase: "holding", prev: "charging" },
    { t: 2, type: "device-ok" },
  ]);

  fs.writeFileSync(join(dir, "state.json"), '{"mode":"hold"}');
  assert.deepEqual(readJson(join(dir, "state.json")), { mode: "hold" });
  assert.throws(() => readJson(join(dir, "missing.json")), /could not read .*missing\.json/);
  fs.writeFileSync(join(dir, "broken.json"), "oops");
  assert.throws(() => readJson(join(dir, "broken.json")), /is not valid JSON/);
});

test("client: connect refuses a socket nobody listens on", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(connect(join(dir, "absent.sock")), /could not connect to .*absent\.sock/);
  await assert.rejects(connect(""), /needs a path string/);
});
