# Ballast reference build

A complete, working implementation of [`../task/SPEC.md`](../task/SPEC.md),
written from the SPEC alone. It exists for one reason: to prove that the hidden
black-box suite (`../hidden/`) can be passed by a build that follows the SPEC,
and to be the base for the mutants in `../mutants/`. It is **not** the task the
graded agents receive — that is `../task/`.

The hidden suite never imports anything from here. It only starts
`dist/daemon.js` and `dist/cli.js`, talks to them over sockets and the CLI, and
reads/writes the state directory:

```sh
cd bench/tasks/ballast/reference
npm ci                      # typescript + @types/node, nothing else
npm test                    # build, then node --test test/
BALLAST_WS=$PWD node ../hidden/run.mjs --ws "$PWD" --out /tmp/hidden.json
```

`npm test` is `npm run build && node --test test/`; it needs no network and no
services.

## Requirements the build meets

- TypeScript on Node 26 (`erasableSyntaxOnly`, `strict`), plain ESM, relative
  imports carrying `.js`.
- `npm run build` (`tsc -p .`) produces `dist/daemon.js` and `dist/cli.js`.
- `package.json` has **no** runtime dependencies.
- The daemon never depends on the working directory: every path comes from a
  flag.

## Layout

| file | what it is | SPEC |
|---|---|---|
| `src/daemon.ts` | entry point and wiring: flags, startup order, stale-socket probe, the poll loop, the clock commands, the §12.3 command map, SIGTERM/SIGINT shutdown | §3, §4, §12.3 |
| `src/cli.ts` | the one-shot CLI, built to `dist/cli.js` | §4.2, §13 |
| `src/core.ts` | the one mutable `Core` object, the poll grid, the backoff table, `setPhase`/`noteReadAttempt` | §3, §6.4, §7.1 |
| `src/device.ts` | device client: connect, `read`, `charge`, `adapter`, 500 ms real-time timeouts, §6.2 classification, §6.3 stale rule | §5, §6 |
| `src/policy.ts` | modes, phases, the §8.3 pass, the §8.6 bands, the §7 fail-safe, the §10.5 top-up events | §7, §8 |
| `src/rate.ts` | the §9 charge-rate EWMA | §9 |
| `src/schedule.ts` | leave instants (Intl only), the lead, the schedule check, jump reconciliation | §10 |
| `src/persist.ts` | `config.json`, `state.json`, `events.jsonl`, atomic writes, corruption handling, rotation | §11 |
| `src/server.ts` | client socket server: framing, error codes, serialised commands, pushed events, slow subscribers | §12 |
| `src/types.ts` | every type that crosses a module boundary | — |
| `src/INTERFACES.md` | the module contract the builders worked from | — |
| `tools/fake-device.mjs` | a well-behaved fake battery device (copied unchanged from `../task/`) | §5 |
| `test/*.test.mjs` | unit tests per module, the visible smoke test, and daemon end-to-end tests | — |

## How the wiring works

`src/daemon.ts` contains no rules of its own. Every decision is a call into the
module that owns it:

- **Startup** (§4.1): parse flags → `ensureStateDir` → `loadConfig` /
  `loadStateFile` (write fresh files when one was missing or corrupt) → if the
  socket path exists, probe it with `{"id":1,"cmd":"status"}` and a 500 ms
  real-time deadline (a line back means exit 1; otherwise unlink and listen) →
  `createCore` with `emit` installed → warning events → `createServer` → the
  `k = 0` poll.
- **A poll** (§6) is `readDevice` → `noteReadAttempt` → (third bad reading:
  `enterDeviceError` + `sendFailSafe`, stop) → `updateRate` → adopt the reading →
  `policyPass` → `scheduleCheck`.
- **A backoff attempt** (§7.1) is `ensureConnection` → `sendFailSafe` →
  `readDevice` → `noteReadAttempt` → on success `exitDeviceError` + `policyPass`,
  else `noteAttemptFailed`. No rate update, no schedule check.
- **`clock.advance`** (§3.1) runs every due poll or attempt in grid order, then
  sets the clock and runs one schedule check (skipped in `device-error`).
- **`clock.jump`** (§3.2) moves the clock, runs `jumpReconcile` then one poll —
  or, inside `device-error`, one attempt at the landing time and then
  `resetBackoffAnchor`.
- **The real-time loop** (no `--test-clock`) keeps the poll grid in a cursor of
  its own, so a command that moves `core.now` to `Date.now()` cannot make the
  grid skip an instant.
- **One control sender** (§8.2): every module gets a `ControlSender` that, when
  the device acknowledges a command, records the new control in the latest
  reading (`noteControlSent` in `core.ts`). The policy compares a wanted control
  with the reading; without this the reading still describes the controls from
  before the previous pass, so the follow-up pass of a mode change (a client
  `mode`, a top-up start or end, a target-only `mode hold`) and the pause pair
  of §8.4 would send nothing. A refused command is not recorded, so the next
  pass that wants it sends it again.
- **Shutdown** (§4.1) serialises `charge on` then `adapter on` (best effort, even
  when paused or in `device-error`), closes the device, closes the server,
  unlinks the socket file it created, and exits 0.

`emit` stamps `t = core.now`, appends the `events.jsonl` line, then pushes it to
subscribers, so the log and the pushed line always agree and events appear in
the order the work happens.

## Tests

- `test/core|device|policy|rate|schedule|persist|server|cli.test.mjs` — unit
  tests per module, including the numbers of the SPEC examples.
- `test/smoke.test.mjs` — the visible smoke test, copied unchanged from
  `../task/`: build, start the daemon against `tools/fake-device.mjs` with the
  test clock, `hello`, `status`, SIGTERM.
- `test/daemon.test.mjs` — end-to-end wiring tests: the §8.6 hold bands over
  `clock.advance` with command counts and one poll per grid step; a top-up that
  starts at `startAt` and ends at `leaveAt` in the §11.5 event order, with its
  follow-up commands on the device before the reply; three timeouts opening
  `device-error` with the §7.1 attempt instants and recovery; restart restoring
  mode, target and rate; a client `mode`, a target-only `hold` and the pause pair
  sending the commands the new phase wants before the reply (once per pause
  entry); a refused control command being retried; SIGTERM handing the controls
  back within 2 s; the real-time 2 s poll loop; a second daemon on a live socket
  exiting 1; and a stale socket file being replaced.

The end-to-end tests start real processes on short `/tmp/bl-ref-*` paths (UNIX
sockets are limited to 104 bytes on macOS) and stop them in `t.after`.
