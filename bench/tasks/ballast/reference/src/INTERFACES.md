# Ballast reference — module interfaces

Four builders implement the reference build from **SPEC.md**. This file plus
`src/types.ts` plus SPEC.md is everything you get; the other modules are stubs
(`throw new Error("not implemented")`) until their owner fills them in.

**SPEC.md is the source of truth.** Where this file names a §, the SPEC text is
what counts. If a signature here looks wrong for the SPEC, stop and say so
instead of changing it.

## Ground rules

- **Do not change an exported name, signature or type.** Every cross-module call
  goes through the signatures below. Add helpers freely *inside* your own files.
- **Do not edit files you do not own** (table below), `src/types.ts` or
  `src/INTERFACES.md`. Need a change there? Ask for it, with the SPEC line.
- TypeScript on Node 26, `strict`, `erasableSyntaxOnly`: no enums, no
  namespaces, no constructor parameter properties. ESM: relative imports carry
  `.js` (`import { x } from "./core.js"`), types with `import type`.
- No runtime dependencies. `devDependencies` stays `typescript` and `@types/node`.
- `npm run build` (`tsc -p .`) must keep producing `dist/daemon.js` and
  `dist/cli.js` with no errors. `npx tsc -p . --noEmit` must stay clean.
- Unit tests: `test/<your>.test.mjs`, run by `node --test test/` after a build,
  importing from `../dist/*.js`. `npm test` = build + `node --test test/`. Test
  the numbers in the SPEC examples.
- Events are appended **in the order the work happens**, never grouped by type
  (SPEC §11.5). Inside a poll: the read's events (`device-error`/`device-ok`),
  then the policy pass's (a `mode` from the unplug rule, then its `phase`), then
  the schedule check's. A top-up start or end logs `topup-start`/`topup-end`,
  then `mode`, then the `phase` of the follow-up pass; a client `mode` during a
  top-up logs `topup-end`, `mode`, then that `phase`. So: emit as the work
  happens, and run the follow-up pass after emitting the `mode` event.

## Ownership

| file | owner | SPEC |
|---|---|---|
| `src/types.ts`, `src/core.ts` | already written (architect) | §3, §6.4, §7.1 |
| `src/device.ts`, `src/policy.ts`, `src/rate.ts` | device+policy builder | §5, §6, §7, §8, §9 |
| `src/schedule.ts`, `src/persist.ts` | schedule+persist builder | §10, §11 |
| `src/server.ts`, `src/cli.ts` | server+cli builder | §12, §13 |
| `src/daemon.ts` | wiring builder | §3, §4, §12.3 glue |

Allowed import edges (everything else means the wiring is wrong):

```
device  -> types
rate    -> types, persist(writeState)
policy  -> types, core, persist(writeState)
schedule-> types, core, policy(beginTopup, finishTopup), persist(writeState), rate(ratePctPerMin)
server  -> types
cli     -> (nothing from src)
daemon  -> everything
core    -> types
persist -> types
```

`policy.ts` and `schedule.ts` never import `device.ts`; they take the
`ControlSender` (`sendControl`) they need as an argument. `daemon.ts` supplies it.

## Cross-cutting types (`src/types.ts`)

`Mode`, `Phase`, `BandAction`, `ClientMode`, `Reading`, `BadReason`,
`ReadResult`, `ControlOp`, `ControlSender`, `Config`, `ConfigKey`, `LeaveMap`,
`Weekday`, `LocalDate`, `RateState`, `StateFile`, `LastSchedule`,
`ScheduleResult`, `TopupEndReason`, `EventBody`, `Event`, `Warning`,
`ErrorCode`, `ClientRequest`, `ClientError`, `ClientReply`, `CommandOutcome`,
`CommandContext`, `CommandHandler`, `CommandMap`, `RunPolicy`, `NextInfo`,
`StatusResult`, `TopupInfo`, `DeviceErrorState`, `Core`.
Helpers: `ok(result)` and `fail(code, message, field?)` build a `CommandOutcome`.

`Core` is the one mutable state object shared by every module. Its fields are
documented inline; the load-bearing ones:

- `now`, `start` (poll-grid origin), `testClock`.
- `config`, `mode`, `prevMode`, `target`, `lastSchedule` — the persisted mirrors.
- `phase`, `band`, `heated`, `reached100`, `topup` — policy state.
- `rate {ewma, updates, markTime, markLevel}` — §9.
- `reading` — the latest **good** reading only; `lastSeq`, `seqSince` — §6.3;
  `failures`, `deviceOk`, `lastOkAt` — §6.4/§12.3.
- `error` — `null` unless in `device-error`; holds the §7.1 backoff anchor
  (`anchorAt`, which a `clock.jump` moves to the landing time), the attempt
  counter, the next attempt instant, and the pending fail-safe commands.
- `handled` — the §10.3 set of handled leave instants.
- `warnings` — §11.4, for the daemon's lifetime.
- `emit(body)` — installed by the daemon; stamps `t = core.now`, appends the
  `events.jsonl` line and pushes it to subscribers.

## `src/core.ts` — shared state and clock (written)

`POLL_INTERVAL_MS` (2000, §3), `BACKOFF_MS` (§7.1 table), `CoreInit`,
`createCore(init)` (persisted fields from `state`, everything else at its startup
value, `handled` seeded with `lastSchedule.leaveAt`), `latestLevel`,
`hasReading`, `inDeviceError`, `canRunPolicy` (reading exists and not in
`device-error`, §8.5), `setPhase`, `noteReadAttempt`, `backoffDelayAfter`,
`nextGridInstant`, `gridInstantsBetween`, `nextDueInstant`.

Two rules that keep other modules honest:

- **Every phase change goes through `setPhase(core, phase)`.** It emits
  `phase {phase, prev}` only on a change and maintains the §9 mark (entering
  `charging` sets it to `(now, level)`, leaving `charging` clears it). Never
  write `core.phase` directly.
- **`noteReadAttempt` is the only writer of `failures`, `deviceOk` and
  `lastOkAt`.** It never touches `core.reading`; the caller adopts a good reading
  after the rate update.

## `src/device.ts` — device client (§5, §6.1, §6.2, §6.3)

One connection for the process, kept in module state (there is one device per
daemon); one request in flight; every request waits at most 500 ms of **real**
time; `id` is the daemon's own counter starting at 1.

- `ensureConnection(core): Promise<boolean>` — §6.1 connect attempt when there is
  no connection, 500 ms timeout; `true` when connected. Never throws.
- `closeDevice(core): void` — drop the connection; the next request reconnects.
- `readDevice(core): Promise<ReadResult>` — ensure a connection, send one
  `read`, classify per §6.2 **in table order** (`connect`, `timeout`, `parse`,
  `reply`, `field`, `stale`), stale per §6.3 against `core.now`/`lastSeq`/
  `seqSince`. On a good reading update `lastSeq`/`seqSince` and return it. Close
  the connection on a timeout (a late line is discarded). Discard lines whose
  `id` is not the in-flight request, and unsolicited lines. Never throws.
- `sendControl(core, op, on): Promise<boolean>` — one `charge`/`adapter`
  command, 500 ms, `true` only on an `ok` reply. Never throws. This is the
  `ControlSender` other modules take as `send`.

`level` outside 0–100, a missing or mistyped read field, a non-finite `tempC`
and a missing/false `ok` are `field`; `ok: false` is `reply`; a line that is not
JSON is `parse`. `raw` is never used by the policy.

## `src/policy.ts` — modes, phases, bands, fail-safe (§7, §8)

Implements §8.1–§8.7 and the §7 device-error fail-safe. The top-up start/end
event machinery of §10.5 lives here (it is the mode machinery of §8.5); the
schedule decides *when* to call it. Every function here that changes the mode
takes `runPolicy: RunPolicy` — the daemon's guarded "run a policy pass at once"
(§8.5: not in `device-error`, not before a good reading).

- `policyPass(core, send)` — §8.3, checks in table order, stop at the first that
  applies. Sets the phase with `setPhase`; writes `core.band`, `core.heated`,
  `core.reached100` (§8.6 sticky bands, §8.3 step 5 hysteresis, §8.7; any mode
  change away from `full` clears `reached100`); `topup` uses `topupTarget` and
  drops the two sail rows, and a level at or above `topupTarget` during a top-up
  sets `core.topup.reachedTarget` (§10.5 level tracking). Writes `state.json`
  when the mode changes. **Change rule (§8.2):** send `charge` then `adapter`,
  each only when it differs from `core.reading`, each awaiting its reply, and
  compare against the reading — never against what was just sent; a failed
  command is simply retried by a later pass. `on-battery` and `starting` send
  nothing; `paused` sends the pair only when the phase was not already `paused`
  (§8.4); `heat-hold` sends `charge off`, `adapter on` as needed and leaves
  `core.band` alone.
- `applyClientMode(core, mode, target, runPolicy)` — §8.5 client `mode`, no
  argument validation (the daemon does that). Cancels a running top-up first
  (`cancelTopup`; the base is its `prevMode`), sets `prevMode = base` when the
  request is `full` and the base is not `full`, and applies `target` for `hold`;
  writes state. Then, only when the mode changed: emit `topup-end` (when it
  cancelled a top-up) then `mode`, then `runPolicy`. A command for the mode
  already in force changes nothing, logs nothing and runs no pass.
- `beginTopup(core, leaveAt, startAt, runPolicy)` — §10.5 start.
- `finishTopup(core, reason: "leave" | "unplug", runPolicy)` — §10.5 end: emits
  `topup-end`, sets `lastSchedule.result = "done"`, clears `core.topup`, writes
  state, restores `prevMode` and emits `mode` when it changed, then `runPolicy`.
  Called from **inside** a policy pass (§8.3 step 2, the unplug rule) it gets a
  no-op `runPolicy`: the pass simply continues with the new mode (§8.5).
- `cancelTopup(core)` — §10.5 end reason `cancelled`: `topup-end`, `lastSchedule
  .result = "cancelled"`, clear `core.topup`, write state, **leave the mode
  alone** so the caller emits a single `mode` event.
- `enterDeviceError(core, reason)` — §7: emit `device-error {reason}`, phase
  `device-error`, open `core.error` (`anchorAt = now`, attempt 0, first attempt at
  `now + 2000`, both fail-safe commands pending).
- `sendFailSafe(core, send)` — §7/§7.1 step 2: send the pending `charge on` then
  `adapter on` regardless of the reading; a failure stays pending.
- `noteAttemptFailed(core)` — §7.1: count the attempt, move `nextAttemptAt` to
  `now + backoffDelayAfter(attempt)`.
- `resetBackoffAnchor(core, at)` — §3.2: a `clock.jump` landing in `device-error`
  restarts the schedule as if the error had been entered at `at` (`anchorAt` and
  `nextAttemptAt` to `at` / `at + 2000`, attempt 0, fail-safe pendings kept). No
  `device-error` event. Does nothing when not in `device-error`.
- `exitDeviceError(core)` — §7.1: emit `device-ok`, clear `core.error`; the next
  policy pass sets the phase.

Heat guard numbers: on at `tempC >= 40.0`, off at `tempC <= 37.0` (§8.3).

## `src/rate.ts` — charge rate (§9)

- `updateRate(core, reading)` — §9 poll step, run before the policy pass while
  `core.reading` is still the previous good reading. Sample only when the
  previous pass's phase is `charging`, `reading.plugged` and
  `reading.level > core.reading.level`; `sample = (level - markLevel) /
  ((now - markTime) / 60000)`; `ewma = updates == 0 ? sample : 0.2 * sample +
  0.8 * ewma`, `updates += 1`, mark ← `(now, level)`; write `state.json`.
- `ratePctPerMin(core)` — `ewma` when `updates >= 3`, else
  `config.defaultRatePctPerMin`.

The mark itself is maintained by `setPhase`; a `clock.jump` does not reset it
(§9) — only leaving `charging` does.

## `src/schedule.ts` — top-up schedule (§10)

Intl only, no timezone library. Every function reads the clock from `core.now`.

- `leaveInstant(timezone, date: LocalDate, hhmm): number` — §10.2's single rule:
  the earliest instant whose local wall-clock reading is on that date and at or
  after `hhmm`. Must reproduce the seven worked examples of §10.2 exactly
  (spring forward, fall back, Nepal +05:45).
- `leadMinutes(core, level): number` — §10.2 lead with `ratePctPerMin(core)`,
  mathematical ceiling, `minLeadMin` floor.
- `nextTopup(core): NextInfo | null` — §10.2 for `status.next` and
  `schedule.get.next`: earliest configured leave instant strictly after
  `core.now`, `startAt = leaveAt - leadMinutes * 60000`, `target = topupTarget`;
  `null` when `leave` is empty or there is no good reading.
- `scheduleCheck(core, runPolicy)` — §10.3. Nothing without a good reading, and
  **nothing at all while in `device-error`** (§7.1: no schedule work in that
  phase; the daemon also skips the call then). End a running top-up at or after
  its leave (`finishTopup(core, "leave", runPolicy)`). Else, for the next leave L
  not in `core.handled` with `now` in `[startAt, leaveAt)`: mark it handled, then
  `beginTopup` when plugged, otherwise emit `skipped {leaveAt}`, set
  `lastSchedule = {leaveAt, "skipped"}`, write state. Never runs a policy pass
  itself; it passes `runPolicy` on.
- `jumpReconcile(core, from, to, runPolicy)` — §10.4, exactly as written there
  (8 days before `from` to 8 days after `to`, largest `startAt` with
  `from < startAt <= to`, `skipped` vs `missed`). Nothing while in
  `device-error`.

`handled` is per daemon run and seeded by `createCore`; `startAt` may be in the
past (§10.3) — that is the "start at once" case, not an error.

## `src/persist.ts` — files (§11)

- `ensureStateDir(stateDir)` — `mkdir -p` and create an empty `events.jsonl`
  when missing.
- `loadConfig(stateDir): {config, warnings, missing}` — §11.1 defaults, §11.4
  validation and corrupt rename (`<name>.corrupt-<n>`, smallest free n).
  `missing: true` only when the file was absent (the daemon then writes it).
- `loadStateFile(stateDir): {state, warnings, missing}` — §11.2 + §11.4; a
  loaded `mode: "topup"` comes back as the loaded `prevMode`.
- `atomicWriteFile(filePath, data)` — §11.3 temp file in the same directory,
  fsync, rename.
- `writeConfig(stateDir, config)` — §11.1 shape, atomic.
- `writeState(core)` — §11.2 shape from `core` (`ewma` unrounded), atomic.
- `appendEvent(stateDir, event)` — §11.5 one line, rotate first when the append
  would pass 1048576 bytes (`.3` dropped, `.2`→`.3`, `.1`→`.2`, `events.jsonl`→
  `.1`). Synchronous, so a returned call is on disk (that is the §4.1 "flush").
- `readLastEvents(stateDir, n)` — §12.3 `log`: last `n`, oldest first, across
  `events.jsonl` and the rotated files.
- `isConfigKey(v)`, `isWeekday(v)`, `isHHMM(v)` — the §10.1/§12.3 name checks.
- `validateConfigValue(key, value)` — §10.1 type and range for one value
  (`timezone` = anything `Intl.DateTimeFormat` accepts, `topupTarget` 50–100 int,
  `minLeadMin` 0–240 int, `defaultRatePctPerMin` > 0 and <= 10, `leave` is not
  settable here).

## `src/server.ts` — client socket server (§12)

- `createServer({socketPath, commands}): Promise<ClientServer>` — listen and
  serve; the daemon has already handled a stale socket file (§4.1).
- `ClientServer.pushEvent(event)` — §12.4: push to subscribers in happen order,
  non-blocking, per-connection queue of 256, one `{event: "lagged", dropped}`
  line before the backlog after drops. The pushed line is the log event with
  `type` renamed to `event` (other fields and `t` unchanged). Only `phase`,
  `mode`, `topup-start`, `topup-end`, `device-error` and `device-ok` are pushed.
- `ClientServer.close()` — stop listening, close connections; do not unlink the
  socket file.
- `serialize(task)` — §12.1: one command/poll at a time, in call order. The
  server runs every handler through it; `daemon.ts` wraps its real-time poll in
  it too.

Framing and errors are in the stub's doc comment and §12.1–§12.2: `\r` stripped,
empty line ignored silently, one reply per other line in request order,
`E_PARSE` (`id: null`, connection stays open) for a non-JSON-object line,
`E_BAD_ARGS` with `field: "cmd"`/`"args"`, `E_UNKNOWN_CMD` for an unknown
string, `E_TOO_LARGE` (65536 bytes without `\n`: reply then close), at least 64
connections, failed writes ignored. The reply `id` echoes the request's `id`, or
`null` when absent. Handlers get `(request, context)`; `context.subscribe()`
marks the connection for pushed events.

## `src/cli.ts` — the CLI (§4.2, §13)

`main(argv): Promise<number>`; the module sets `process.exitCode` itself.
`--socket` (default `/tmp/ballast.sock`) and `--json` are lifted out anywhere on
the line, then the command is parsed against §13's table, shape-checked only
(exit 2 + usage on stderr for an unknown command, a bad `mode`, a non-number
target, a bad weekday, a non-integer `-n`). `config set` values go through
`JSON.parse` when that succeeds and stay raw strings otherwise. Exit 3 when the
socket is missing, refused or silent; exit 4 on an error reply with the error's
`message` on stderr and nothing on stdout; `--json` prints exactly
`JSON.stringify(result)` and nothing else. Human output is free-form.

## `src/daemon.ts` — entry point and wiring (§3, §4, §12.3)

`main(argv)` is the only export. This is the only place that composes the
modules, and it builds the §12.3 command map (a `CommandMap` from types.ts)
internally, so each handler closes over this run's `core`. Use the flows below
literally; they are the SPEC's own order.

```ts
// Guarded policy pass: §8.5 "does not apply while device-error or no good reading".
const runPolicy = async () => {
  if (canRunPolicy(core)) await policyPass(core, sendControl);
};

// §6 poll
core.now = t;
const res = await readDevice(core);
noteReadAttempt(core, res);
if (!res.ok && core.failures >= 3) {          // §7, third in a row
  enterDeviceError(core, res.reason);
  await sendFailSafe(core, sendControl);      // charge on, then adapter on
  return;                                     // poll ends: no rate/policy/schedule
}
if (res.ok) {
  updateRate(core, res.reading);              // core.reading is still the old one
  core.reading = res.reading;
}
await policyPass(core, sendControl);          // on a bad read: the earlier reading
await scheduleCheck(core, runPolicy);

// §7.1 backoff attempt
core.now = t;
if (!(await ensureConnection(core))) {
  noteReadAttempt(core, { ok: false, reason: "connect" });
  noteAttemptFailed(core);
  return;
}
await sendFailSafe(core, sendControl);
const r = await readDevice(core);
noteReadAttempt(core, r);
if (r.ok) {
  exitDeviceError(core);                      // device-ok, core.error = null
  core.reading = r.reading;
  await policyPass(core, sendControl);        // §7.1 step 3
} else {
  noteAttemptFailed(core);
}
// An attempt runs neither the rate update nor the schedule check (§7.1).
```

`clock.advance {ms}` (§3.1), after validating `ms` and `--test-clock`:

```ts
const end = core.now + ms;
for (let t = nextDueInstant(core); t <= end; t = nextDueInstant(core)) {
  if (core.error !== null) await attempt(t); else await poll(t);
}
core.now = end;
if (core.error === null) await scheduleCheck(core, runPolicy); // §3.1: skipped in device-error
return ok({ now: core.now });
```

`clock.jump {ms}` (§3.2): `from = core.now`, `core.now += ms`, then

```ts
if (core.error === null) {
  await jumpReconcile(core, from, core.now, runPolicy);  // §3.2: no schedule work in device-error
  await poll(core.now);
} else {
  await attempt(core.now);        // the landing time is one backoff attempt (§3.2, §7)
  if (core.error !== null) resetBackoffAnchor(core, core.now);  // and the new schedule anchor
}
return ok({ now: core.now });
```

A jump landing in `device-error` thus runs one attempt at `to`; if it fails, the
next attempts are `to + 2000`, `to + 6000`, `to + 14000`, … (anchor reset after
the attempt), `failures` keeps rising and no `device-error` event is emitted.

Startup (§4.1), in this order: parse flags (bad → stderr, exit 2) →
`ensureStateDir`, `loadConfig`, `loadStateFile` (write `config.json`/
`state.json` when `missing`) → if the socket file exists, probe it with
`{"id":1,"cmd":"status"}` and a 500 ms real-time deadline: a complete line back
means a live daemon (close, stderr, exit 1), otherwise unlink and listen →
`createCore` and install `emit` as
`{...body, t: core.now}` → `appendEvent` → `pushEvent` → emit one `warning`
event per corrupt-file warning → `createServer` with the command map → the
`k = 0` poll at `core.start`. The warning events are emitted before the server
exists, so `emit` keeps the server in a variable that may still be undefined and
skips the push then (no subscriber exists anyway). Without `--test-clock`, keep
polling with real-time timers at `nextDueInstant(core)` and `core.now =
Date.now()` in every poll, wrapped in `serialize`. Install the SIGTERM/SIGINT
handlers early.

Shutdown (§4.1): `sendControl(core, "charge", true)` then
`sendControl(core, "adapter", true)`, best effort, ignore failures; close the
device; `server.close()`; unlink the socket file this daemon created; exit 0
within 2 s. No shutdown event.

Commands (§12.3) are `hello`, `status`, `mode`, `config.get`, `config.set`,
`schedule.get`, `schedule.set`, `log`, `subscribe`, `clock.advance`,
`clock.jump`. Validation and result shapes are the SPEC tables; a failure is
`fail(code, message, field)`, a success `ok(result)`. `status` builds
`StatusResult` from `core` plus `nextTopup(core)`; `status` and `config.set`/
`schedule.set` never touch the device, run a policy pass or a schedule check.
`config.set`/`schedule.set` write `config.json` and emit one `config` event per
changed key (`leave.<day>` for `schedule.set`) — only for real changes.
`mode` validation: `topup` is `E_STATE`, an unknown value is `E_BAD_ARGS` with
`field: "mode"`, `target` only with `hold`, integer 20–100, else `E_BAD_ARGS`
with `field: "target"`. `clock.*` without `--test-clock`, or `ms` not a positive
integer `<= 604800000`, is `E_BAD_ARGS` with `field: "ms"`.
