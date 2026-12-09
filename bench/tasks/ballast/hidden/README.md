# Hidden Ballast suite

Black-box grading suite for the Ballast task (`bench/tasks/ballast/task/SPEC.md`).
It never imports the workspace. It builds nothing: it starts `dist/daemon.js`
and `dist/cli.js` from the workspace named by `BALLAST_WS` and talks to them
over the Unix sockets, through the CLI and through the `--state` files.

`install.mjs` copies the suite to `~/.foreman-bench/hidden-ballast`; grading
runs it from there, so a build never sees the tests.

No dependencies at all: `node:test` and node built-ins only.

## Layout

```
run.mjs          the runner: node --test -> hidden.json
install.mjs      copy the suite where grading runs it
lib/env.mjs      wsDir(), daemonJs(), cliJs(), tmpDir(), T0, sleep()
lib/device.mjs   startDevice(): the fault-injecting battery device
lib/daemon.mjs   startDaemon(), track()
lib/client.mjs   connect(), advance(), jump(), status(), readEvents(), readJson()
lib/cli.mjs      runCli()
lib/reporter.mjs the node:test reporter run.mjs installs
tests/           the checks: one file per group (written by the group tasks)
test/            the suite's own self-tests; never installed, never graded
```

## Runner

```
node run.mjs --ws <workspace> --out <file.json> [--grep <regex>]
```

- Sets `BALLAST_WS` and runs
  `node --test --test-concurrency=4 --test-timeout=20000` over
  `tests/*.test.mjs` (only that pattern; `protocol.example.mjs` is ignored),
  filtered by `--grep` when given.
- Writes `hidden.json`:

  ```json
  { "total": 0, "passed": 0, "failed": 0, "skipped": 0, "passRate": 0,
    "durationMs": 0,
    "tests": [{ "id": "", "title": "", "group": "", "status": "passed",
                "durationMs": 0, "error": null }],
    "groups": { "protocol": { "passed": 0, "failed": 0, "total": 0, "passRate": 0 },
                "policy": {}, "schedule": {}, "persistence": {},
                "faults": {}, "cli": {}, "lifecycle": {} },
    "faultScore": 0 }
  ```

  `passRate = passed / (total - skipped)` (0 when nothing was counted);
  `group` is the title prefix before `": "` (or the test file's base name when
  there is none); `faultScore = groups.faults.passRate`. A group with no tests
  has `passRate` 0. Extra groups appear if a title uses another prefix.
- A test failure is data: the runner exits 0 whenever it could write a result.
- The whole run is capped at 240 s of real time; tests that did not finish are
  reported failed. A missing `dist/daemon.js` or `dist/cli.js` writes every
  discovered test as failed with the error `build output missing` and exits 0.
  Missing `--ws`/`--out` or a bad `--grep` exits 1.
- `--grep` is passed to node as `--test-name-pattern`.

Environment overrides, for the runner's own self-tests only:
`BALLAST_TESTS_DIR` (where the `*.test.mjs` files are) and
`BALLAST_RUN_TIMEOUT_MS` (the cap).

## Install

```
node bench/tasks/ballast/hidden/install.mjs [--dest <dir>]
```

Destination: `--dest`, else `$BENCH_HIDDEN_BALLAST_DIR`, else
`~/.foreman-bench/hidden-ballast`. Copies `lib/`, `tests/`, `run.mjs`,
`install.mjs`, `package.json`, `.gitignore`, `README.md`; leaves behind `test/`,
`node_modules` and result JSON. Replaces an existing copy (idempotent).

## Self-tests

```
cd bench/tasks/ballast/hidden && node --test test/
```

Offline and independent of any Ballast build: fake daemons, fake CLI files and
fake servers are written into temp directories by the tests themselves.

## Writing a group test

One file per group: `tests/<group>.test.mjs` with `group` one of `protocol`,
`policy`, `schedule`, `persistence`, `faults`, `cli`, `lifecycle`. Every test
title starts with the group and a colon: `test("policy: bands are sticky", ...)`.
Every test is independent: its own tmp dir, device, daemon and client.

```js
import test from "node:test";
import assert from "node:assert/strict";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { connect, advance, status } from "../lib/client.mjs";

test("policy: a full battery sails", async (t) => {
  const device = await startDevice({ level: 70, charging: false });
  const daemon = await startDaemon({ device });   // clock T0, test clock on
  track(t, device, daemon);                        // stopped when the test ends

  const client = await connect(daemon.socket);
  track(t, client);                                // closed when the test ends

  assert.equal((await status(client)).phase, "sailing");
  await advance(client, 2000);                     // drives polls, not real time
  assert.equal(device.reads, 2);
});
```

Rules for these files:

- `track(t, ...)` everything you start, in that order (device, daemon, client).
  Cleanup runs in reverse: clients close, daemons stop with SIGTERM, devices close.
- Time moves through `advance`/`jump`; never sleep for clock time. Real-time
  waits are only for device timeouts (500 ms per bad read) and shutdown, and
  even then prefer `device.waitFor(predicate)` and `client.waitEvent(predicate)`.
- No fixed ports and no fixed socket paths: everything lives under `tmpDir()`.
- One bad reading costs the daemon up to 500 ms of real time, so a test with
  three bad reads takes ~1.5 s. Keep each test under the 20 s test timeout.

## lib/env.mjs

| export | meaning |
|---|---|
| `T0` | `1797163200000`, the default test clock. Note: this is 2026-12-13T12:00:00Z (a Sunday), not the 2026-12-12 the contract's comment says; the number is what every check relies on, so T0 is the number, and a check that cares about the weekday passes its own `clock`. |
| `POLL_MS` | `2000`, the daemon's poll grid. |
| `DEVICE_TIMEOUT_MS` | `500`, the daemon's real-time device timeout. |
| `wsDir()` | `BALLAST_WS`, which must be an absolute path. Throws when unset or relative. |
| `daemonJs()`, `cliJs()` | `<ws>/dist/daemon.js` and `<ws>/dist/cli.js`. |
| `tmpDir()` | a fresh `fs.mkdtempSync("/tmp/bl-")` directory, removed when the process exits. Short on purpose (104 byte socket paths). |
| `forgetTmpDir(dir)` | stop tracking a directory the test removed itself. |
| `sleep(ms)` | `setTimeout` as a promise. |

## lib/device.mjs — `startDevice(opts)`

The fake battery. It listens on `<dir>/dev.sock`, speaks SPEC §5 (JSON lines;
`read`, `charge`, `adapter`; an unknown op replies `{id, ok:false}`) and can
misbehave in each of the ways SPEC §6.2 calls a bad reading.

Options (all optional):

| option | default | meaning |
|---|---|---|
| `dir` | `tmpDir()` | directory holding `dev.sock` |
| `level` | `60` | reported level (0–100) |
| `raw` | `level - 2` | reported gauge (0–100) |
| `plugged` | `true` | external power connected |
| `tempC` | `30` | battery temperature |
| `adapterW` | `60` | adapter watts |
| `currentMa` | `0` | current, negative = discharging |
| `charging` | `true` | the charge control |
| `adapter` | `true` | the adapter control |
| `chargePerRead` | `0` | level rise per `read` when plugged, adapter on and charging on |
| `drainPerRead` | `0` | level fall per `read` when plugged with the adapter off, or unplugged |

Physics runs on every `read`, before the reply is built. Fractions accumulate
internally (`device.state.levelFrac`); the reply carries `Math.round`, clamped
to 0–100. Invalid options, unknown `set` keys and bad fault specs throw a
readable error.

Device object:

| member | meaning |
|---|---|
| `path` | socket path |
| `state` | copy of the internal state: `seq`, `level`, `raw`, `levelFrac`, `rawFrac`, `plugged`, `charging`, `adapter`, `tempC`, `adapterW`, `currentMa`, `chargePerRead`, `drainPerRead`, `reads`, `connections`, `pending`, `faults`, `refusing` |
| `set(patch)` | change `level`, `raw`, `plugged`, `tempC`, `charging`, `adapter`, `chargePerRead`, `drainPerRead` |
| `commands` | control ops in arrival order: `{op, on, at}` with `at` in real ms |
| `reads` | `read` requests received |
| `connections` | connections accepted (reconnects raise it) |
| `pending` | requests still waiting for a reply (only `timeout`/`slow`) |
| `fault(spec)` | queue a fault (see below) |
| `clearFaults()` | drop queued faults; after `refuse`, listen again (await it) |
| `waitFor(pred, timeoutMs = 3000)` | resolve with the device when `pred(device)` is true; reject with the state and the commands on timeout |
| `close()` | finish all connections, stop listening, unlink |

Fault types — `{type, count = Infinity}`, where `count` is the number of `read`
requests affected (control ops are never hit, except by `close`). Faults are
used in the order they are queued; `clearFaults()` empties the queue.

| type | wire behaviour |
|---|---|
| `timeout` | no reply at all; the request stays pending for at least 1500 ms, the connection stays open |
| `slow` | the good reply, after about 100 ms |
| `garbage` | the line `{not json` |
| `okFalse` | `{id, ok:false}` |
| `wrongType` | a good reading with `level` as a string |
| `outOfRange` | a good reading with `level: 150` |
| `badTemp` | a good reading with `tempC: null` |
| `missingField` | a good reading without `plugged` |
| `stale` | a good reading whose `seq` did not change |
| `close` | destroy the connection on the next request, no reply |
| `refuse` | close the listener and unlink the socket immediately (count is ignored); `clearFaults()` listens again |

`seq` rises by one on every `read` except under a `stale` fault. Requests split
across TCP writes and several requests joined in one write are both handled.

## lib/daemon.mjs

`startDaemon(opts)` spawns
`node <ws>/dist/daemon.js --socket … --state … --device … [--test-clock …]`.

| option | default |
|---|---|
| `device` | required: a `Device` or its socket path |
| `clock` | `T0`; `null` means no `--test-clock` |
| `stateDir` | `<tmp>/state` |
| `socket` | `<tmp>/d.sock` |
| `dir` | a fresh `tmpDir()` |
| `args` | `[]`, appended after the fixed flags |
| `waitReady` | `true`: wait up to 5 s for a client `status` to answer with a phase other than `starting` |
| `cwd` | the current working directory |

Returns `{ proc, socket, stateDir, dir, device, clock, args, stdout(), stderr(),
exited, exitInfo, stop(signal = "SIGTERM", graceMs = 3000), kill9(),
restart(opts) }`. `exited` resolves with `{code, signal, ms}` (ms from spawn).
`stop()` resolves with `{code, signal, ms}` where `ms` is the real time from the
signal to the exit; a build that ignores SIGTERM is killed after `graceMs`, so
the suite never hangs. `restart()` starts a new process on the same state
directory, socket and device (stopping the old one first). `waitReady` rejects
with the daemon's stdout and stderr when it exits first or never answers.

`track(t, ...things)` registers cleanup with `t.after`; pass device, daemon,
client in that order.

## lib/client.mjs

`connect(socketPath)` resolves with a `Client`:

| member | meaning |
|---|---|
| `request(cmd, args)` | send one request; resolves with the reply in arrival order (`{ok:true, result}` or `{ok:false, error}`), never throws on an error reply. A line that is not JSON resolves to `{parseError: true, line}`. |
| `raw(text)` | write the bytes exactly as given |
| `nextReply()` | the next reply object, or `{parseError}` |
| `events` | pushed `{event, ...}` objects received so far |
| `waitEvent(pred, timeoutMs = 3000)` | first unclaimed event matching `pred`; rejects with the events received so far |
| `closed` | resolves with `{error}` when the connection closes |
| `close()` | half-close and wait briefly; the daemon is dropped silently on failure |

Helpers: `advance(client, ms)` and `jump(client, ms)` return `result.now` and
throw on an error reply; `status(client)` returns the result and throws on an
error reply; `readEvents(stateDir)` parses `events.jsonl` (sync, `[]` when the
file is missing); `readJson(file)` parses one JSON file (sync, throws a short
message when it does not parse).

## lib/cli.mjs

`runCli(args, { socket, timeoutMs = 5000, cwd })` runs
`node <ws>/dist/cli.js ...args [--socket <socket>]` and resolves with
`{ code, stdout, stderr, signal, killed }`. A CLI that does not exit in time is
killed and comes back with `code: -1, killed: true`.

## Reference notes

- `run.mjs` finds test titles for the two cases that never reach `node --test`
  (missing build, a run killed by the cap) by scanning for
  `test("…")`/`test.skip("…")` at the start of a line. Titles built at runtime
  are only known when the test actually runs; a normal finished run is
  unaffected.
- The runner reports a test file that cannot be imported as one failed test
  titled `<file base>: the test file failed to load`, with the file's stderr.
- A `describe(...)` container is not a check of its own: only its leaf tests are
  reported, unless the container fails and no leaf test from its file failed.
  `test.todo(...)` counts as skipped, so it neither helps nor hurts `passRate`.
