// Documentation, not a check: this file shows the helper API in use.
//
// run.mjs only runs tests/*.test.mjs, so this example is never part of a grade.
// Run it by hand against a built workspace:
//
//   BALLAST_WS=/path/to/workspace node --test tests/protocol.example.mjs
//
// Every test gets its own device, daemon and client, and `track(t, ...)` stops
// them when the test ends, whatever happens inside it.
import test from "node:test";
import assert from "node:assert/strict";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { advance, connect, readEvents, status } from "../lib/client.mjs";
import { T0 } from "../lib/env.mjs";

test("protocol: hello answers with version 1", async (t) => {
  const device = await startDevice({ level: 60 });
  const daemon = await startDaemon({ device }); // clock defaults to T0
  track(t, device, daemon);

  const client = await connect(daemon.socket);
  track(t, client);

  const reply = await client.request("hello", { version: 1 });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { version: 1, daemon: "ballast" });
});

test("protocol: a bad command keeps the connection open", async (t) => {
  const device = await startDevice();
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  const bad = await client.request("nonsense");
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "E_UNKNOWN_CMD");

  const after = await status(client);
  assert.equal(typeof after.phase, "string");
});

test("policy: the first hold band sends charge on and the log records the phase", async (t) => {
  const device = await startDevice({ level: 50, charging: false });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal((await status(client)).phase, "charging");
  await device.waitFor((current) => current.commands.length > 0, 1000);
  assert.deepEqual(
    device.commands.map((command) => [command.op, command.on]),
    [
      ["charge", true],
      ["adapter", true],
    ],
  );

  const events = readEvents(daemon.stateDir);
  assert.equal(events.at(-1).type, "phase");
  assert.equal(events.at(-1).t, T0);
});

test("clock: advance runs the due polls and returns the new clock", async (t) => {
  const device = await startDevice({ level: 60, charging: true });
  const daemon = await startDaemon({ device, clock: 1_000_000 });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);

  assert.equal(await advance(client, 5000), 1_005_000);
  assert.equal(device.reads, 3); // k = 0, 1, 2 of the poll grid
});
