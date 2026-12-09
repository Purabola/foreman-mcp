// Every fixed number in the suite's own contract, in one table. Each entry
// names the requirement it comes from so a change is a deliberate decision.
import test from "node:test";
import assert from "node:assert/strict";
import { FORGET_AFTER_MS, SLOW_REPLY_MS, WAIT_FOR_TIMEOUT_MS } from "../lib/device.mjs";
import { PROBE_TIMEOUT_MS, READY_TIMEOUT_MS, STOP_GRACE_MS } from "../lib/daemon.mjs";
import { DEFAULT_EVENT_TIMEOUT_MS } from "../lib/client.mjs";
import { DEFAULT_TIMEOUT_MS } from "../lib/cli.mjs";
import { DEVICE_TIMEOUT_MS, POLL_MS, T0 } from "../lib/env.mjs";
import { RUN_CAP_MS, TEST_CONCURRENCY, TEST_TIMEOUT_MS } from "../run.mjs";

export const LIMITS = [
  ["T0", T0, 1797163200000, "the contract's default test clock"],
  ["POLL_MS", POLL_MS, 2000, "SPEC §3: poll grid is 2000 ms"],
  ["DEVICE_TIMEOUT_MS", DEVICE_TIMEOUT_MS, 500, "SPEC §5: device reply timeout"],
  ["SLOW_REPLY_MS", SLOW_REPLY_MS, 100, "contract: a slow reply is about 100 ms"],
  ["FORGET_AFTER_MS", FORGET_AFTER_MS, 1510, "contract: a timeout hangs for at least 1500 ms"],
  ["READY_TIMEOUT_MS", READY_TIMEOUT_MS, 5000, "contract: wait up to 5 s for readiness"],
  ["PROBE_TIMEOUT_MS", PROBE_TIMEOUT_MS, 400, "below the daemon's own 500 ms probe budget"],
  ["STOP_GRACE_MS", STOP_GRACE_MS, 3000, "SPEC §4.1: shutdown within 2 s, kill after that"],
  ["WAIT_FOR_TIMEOUT_MS", WAIT_FOR_TIMEOUT_MS, 3000, "device.waitFor default"],
  ["DEFAULT_EVENT_TIMEOUT_MS", DEFAULT_EVENT_TIMEOUT_MS, 3000, "waitEvent default"],
  ["DEFAULT_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 5000, "runCli default"],
  ["RUN_CAP_MS", RUN_CAP_MS, 240_000, "contract: the whole run is capped at 240 s"],
  ["TEST_TIMEOUT_MS", TEST_TIMEOUT_MS, 20_000, "contract: 20 s per test"],
  ["TEST_CONCURRENCY", TEST_CONCURRENCY, 4, "contract: --test-concurrency=4"],
];

test("numbers: every fixed limit has the value the contract fixes", () => {
  for (const [name, actual, expected, why] of LIMITS) {
    assert.equal(actual, expected, `${name} must be ${expected} (${why}), got ${actual}`);
  }
});

test("numbers: the slow reply is clearly inside the daemon timeout and the hang clearly outside", () => {
  assert.ok(SLOW_REPLY_MS < DEVICE_TIMEOUT_MS / 2, "a slow reply must be far below 500 ms");
  assert.ok(SLOW_REPLY_MS >= 50, "a slow reply must be long enough to be visible");
  assert.ok(FORGET_AFTER_MS >= 1500, "a timed-out request must hang for at least 1500 ms");
  assert.ok(FORGET_AFTER_MS >= DEVICE_TIMEOUT_MS * 3, "a timeout must be at least 3x the 500 ms budget");
});
