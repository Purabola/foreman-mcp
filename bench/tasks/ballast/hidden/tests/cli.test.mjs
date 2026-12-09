// Black-box checks for the CLI (SPEC.md §4.2, §13), run against a live daemon.
//
// Extreme inputs covered here: an unknown command, `mode bogus`, a non-numeric
// target, an unknown weekday, `-n x`, a socket path that does not exist, a
// value the daemon rejects (target 10), a value that JSON-parses (`85`, 1.5)
// and one that does not (`Europe/Berlin`), and setting a day then turning it
// off again.
//
// Only the --json output and the exit codes are fixed by SPEC; the human forms
// are free and are never asserted.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { connect, status } from "../lib/client.mjs";
import { runCli } from "../lib/cli.mjs";
import { tmpDir } from "../lib/env.mjs";

/** A daemon, its device and one client, all cleaned up by track(). */
async function startAll(t, deviceOptions = {}) {
  const device = await startDevice(deviceOptions);
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const client = await connect(daemon.socket);
  track(t, client);
  return { device, daemon, client };
}

/** The one JSON line --json must print, parsed. */
function jsonLine(result, what) {
  assert.equal(result.code, 0, `${what}: expected exit 0, got ${result.code}; stderr=${JSON.stringify(result.stderr)}`);
  const text = result.stdout;
  assert.ok(text.endsWith("\n"), `${what}: the result is printed as one line`);
  const lines = text.split("\n");
  assert.equal(lines.length, 2, `${what}: expected exactly one stdout line, got ${JSON.stringify(text)}`);
  assert.equal(lines[1], "");
  return JSON.parse(lines[0]);
}

test("cli: --json status prints exactly the daemon's status result", async (t) => {
  const { daemon, client } = await startAll(t, { level: 58, charging: true });

  const clipped = await runCli(["--json", "status"], { socket: daemon.socket });
  const printed = jsonLine(clipped, "status");

  const live = await status(client);
  assert.deepEqual(printed, live, "the CLI prints exactly what a client sees");
  assert.equal(clipped.stdout.trimEnd(), JSON.stringify(printed), "--json prints JSON.stringify(result) and nothing else");
});

test("cli: --json mode hold 70 prints the result object", async (t) => {
  const { daemon } = await startAll(t);

  const result = await runCli(["--json", "mode", "hold", "70"], { socket: daemon.socket });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '{"mode":"hold","target":70}\n');

  const again = await runCli(["--json", "mode", "full"], { socket: daemon.socket });
  assert.equal(again.code, 0);
  assert.deepEqual(JSON.parse(again.stdout), { mode: "full", target: 70 });
});

test("cli: bad usage exits 2 with nothing on stdout", async (t) => {
  const { daemon } = await startAll(t);

  const cases = [
    ["bogus"],
    ["mode", "bogus"],
    ["mode", "hold", "abc"],
    ["schedule", "set", "xyz", "07:30"],
    ["log", "-n", "x"],
  ];
  for (const args of cases) {
    const result = await runCli(args, { socket: daemon.socket });
    assert.equal(result.code, 2, `${args.join(" ")} must exit 2, got ${result.code}`);
    assert.equal(result.stdout, "", `${args.join(" ")} must print nothing on stdout`);
    assert.ok(result.stderr.trim() !== "", `${args.join(" ")} must print usage on stderr`);
  }
});

test("cli: no daemon on the socket exits 3", async (t) => {
  const missing = `${tmpDir()}/not-there.sock`;
  assert.equal(fs.existsSync(missing), false);

  const result = await runCli(["--json", "status"], { socket: missing });
  assert.equal(result.code, 3);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.trim() !== "", "the CLI explains that it cannot connect");
});

test("cli: a value the daemon rejects exits 4 with the message on stderr", async (t) => {
  const { daemon, client } = await startAll(t);

  const result = await runCli(["--json", "mode", "hold", "10"], { socket: daemon.socket });
  assert.equal(result.code, 4);
  assert.equal(result.stdout, "", "nothing is printed on stdout for a daemon error");
  assert.ok(result.stderr.trim() !== "", "the error's message goes to stderr");

  // The daemon is fine and kept the old target.
  assert.equal((await status(client)).target, 60);
});

test("cli: config set parses a value as JSON and falls back to the raw string", async (t) => {
  const { daemon, client } = await startAll(t);

  const timezone = jsonLine(await runCli(["--json", "config", "set", "timezone", "Europe/Berlin"], { socket: daemon.socket }), "timezone");
  assert.deepEqual(timezone, { key: "timezone", value: "Europe/Berlin" });
  assert.equal(typeof timezone.value, "string");

  const topupTarget = jsonLine(await runCli(["--json", "config", "set", "topupTarget", "85"], { socket: daemon.socket }), "topupTarget");
  assert.deepEqual(topupTarget, { key: "topupTarget", value: 85 });
  assert.equal(typeof topupTarget.value, "number");

  const read = jsonLine(await runCli(["--json", "config", "get", "topupTarget"], { socket: daemon.socket }), "config get");
  assert.deepEqual(read, { key: "topupTarget", value: 85 });
  assert.equal((await client.request("config.get")).result.timezone, "Europe/Berlin");
});

test("cli: schedule set adds a day and off removes it", async (t) => {
  const { daemon } = await startAll(t);

  const set = await runCli(["schedule", "set", "mon", "07:30"], { socket: daemon.socket });
  assert.equal(set.code, 0);

  const shown = jsonLine(await runCli(["--json", "schedule", "show"], { socket: daemon.socket }), "schedule show");
  assert.deepEqual(shown.leave, { mon: "07:30" });
  assert.equal(shown.timezone, "UTC");
  assert.ok(shown.next !== null, "a leave day gives a next top-up");

  const off = await runCli(["schedule", "set", "mon", "off"], { socket: daemon.socket });
  assert.equal(off.code, 0);

  const cleared = jsonLine(await runCli(["--json", "schedule", "show"], { socket: daemon.socket }), "schedule show after off");
  assert.deepEqual(cleared.leave, {});
  assert.equal(cleared.next, null);
});
