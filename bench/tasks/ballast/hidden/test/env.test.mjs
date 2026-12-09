// The shared paths and numbers in lib/env.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isAbsolute, join } from "node:path";
import { DEVICE_TIMEOUT_MS, POLL_MS, T0, cliJs, daemonJs, sleep, tmpDir, wsDir } from "../lib/env.mjs";

function withWs(value, fn) {
  const previous = process.env.BALLAST_WS;
  if (value === undefined) delete process.env.BALLAST_WS;
  else process.env.BALLAST_WS = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.BALLAST_WS;
    else process.env.BALLAST_WS = previous;
  }
}

test("env: wsDir refuses a missing or relative BALLAST_WS", () => {
  withWs(undefined, () => assert.throws(wsDir, /BALLAST_WS is not set/));
  withWs("", () => assert.throws(wsDir, /BALLAST_WS is not set/));
  withWs("relative/ws", () => assert.throws(wsDir, /must be an absolute path/));
});

test("env: daemonJs and cliJs point inside <ws>/dist", () => {
  withWs("/tmp/bl-ws", () => {
    assert.equal(wsDir(), "/tmp/bl-ws");
    assert.equal(daemonJs(), join("/tmp/bl-ws", "dist", "daemon.js"));
    assert.equal(cliJs(), join("/tmp/bl-ws", "dist", "cli.js"));
    assert.ok(isAbsolute(daemonJs()));
  });
});

test("env: tmpDir gives a fresh short directory under /tmp", () => {
  const first = tmpDir();
  const second = tmpDir();
  assert.notEqual(first, second);
  assert.ok(first.startsWith("/tmp/bl-"), first);
  assert.ok(fs.statSync(first).isDirectory());
  // A socket inside it must stay under the 104 byte macOS limit.
  assert.ok(join(first, "dev.sock").length < 104);
});

test("env: T0 and the timing constants are the contract's numbers", () => {
  assert.equal(T0, 1797163200000);
  assert.ok(Number.isInteger(T0));
  assert.equal(new Date(T0).toISOString(), "2026-12-13T12:00:00.000Z");
  assert.equal(POLL_MS, 2000);
  assert.equal(DEVICE_TIMEOUT_MS, 500);
});

test("env: sleep waits about the requested time", async () => {
  const startedAt = Date.now();
  await sleep(60);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 50 && elapsed < 2000, `sleep(60) took ${elapsed} ms`);
});
