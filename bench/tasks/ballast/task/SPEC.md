# Ballast — daemon and CLI spec

This is the complete spec. Build it exactly. Every name, code, number and message shape in this file is required.

`ballast` is a long-running daemon plus a CLI. The daemon keeps a simulated laptop battery near a target charge level by talking to a battery device over a Unix socket. It serves clients over its own Unix socket, keeps its config and state on disk, runs a weekly top-up schedule in a configured IANA time zone, and stays safe when the device misbehaves. All of the daemon's timing runs on an injectable clock, so a test can drive time step by step.

## 1. The two programs

| file | what it is |
|---|---|
| `dist/daemon.js` | the daemon; talks to the device (a client of the device socket) and serves clients (a server on its own socket) |
| `dist/cli.js` | a one-shot client that sends one command and prints the result |

The daemon is the only long-running process. Build both from TypeScript with `npm run build`, and nothing else.

## 2. Project rules

- TypeScript on Node 26. `npm run build` runs `tsc` and must produce `dist/daemon.js` and `dist/cli.js`.
- `package.json` has **no runtime dependencies**. `dependencies` must be absent or empty. `devDependencies` may contain only `typescript` and `@types/node`.
- The repo already has `src/daemon.ts` and `src/cli.ts` as entry points, a `tsconfig.json`, and `tools/fake-device.mjs`. Put your code wherever you like under `src/`; keep the two entry points.
- `tools/fake-device.mjs` is a well-behaved fake device for your own tests (it does not inject faults). Nothing in the daemon may depend on it: the daemon uses only the protocol in §5.
- `npm test` runs a visible smoke test. It must pass. It builds, starts the daemon against the fake device with the test clock, connects, sends `hello` and `status`, checks that `phase` is one of the values in §8, and stops the daemon with SIGTERM.
- The daemon must not depend on the working directory: every path comes from a flag.

## 3. Clock

The daemon has one clock. Everything the daemon does is stamped with it: poll instants, schedule decisions, event times `t`, `lastOkAt`, `next`.

- Without `--test-clock`, the clock is the wall clock (`Date.now()`), and the daemon polls every 2000 ms of real time.
- With `--test-clock <epochMs>`, the clock starts at that value and **only moves through the client commands `clock.advance` and `clock.jump`** (§12). Real time never moves it, and there are no real-time polls.

Poll instants are fixed: if the daemon's start clock value is `start`, its poll instants are `start + 2000k` for `k = 0, 1, 2, …`. The `k = 0` poll is the first device read at startup (§4). The grid never moves, not after a device error and not after a `clock.jump`.

Device I/O timeouts always use real time, not this clock, because the device is a real socket.

### 3.1 `clock.advance {ms}`

Advance the clock from `now` to `now + ms` in steps:

1. For every poll instant `t` with `now < t <= now + ms`, in increasing order: set the clock to `t` and run one poll (§6). While the daemon is in `device-error`, the regular poll instants are replaced by the backoff attempt instants of §7; run those instead, in the same way.
2. Set the clock to `now + ms` and run one schedule check (§10.3) with no device read. While the daemon is in `device-error` this check is skipped.
3. Reply `{now}`.

Example: start clock `1000000`. `clock.advance {ms: 5000}` runs polls at `1002000` and `1004000`, then sets the clock to `1005000`, runs one schedule check, and replies `{"now": 1005000}`. The poll at `1006000` has not run.

### 3.2 `clock.jump {ms}`

Move the clock forward in one step, as if the machine slept: `now = now + ms`, with no polls in between. Then:

1. Run the jump reconciliation of §10.4. While the daemon is in `device-error` it is skipped entirely: a jump does no schedule work in that phase (no reconciliation, and the poll of step 2 is a backoff attempt, which has no schedule check).
2. Run one poll (§6) at the new `now`. While the daemon is in `device-error`, this poll is a **backoff attempt** instead (§7.1), and it becomes the new start of the backoff schedule.
3. Reply `{now}`.

Example: the daemon is in `device-error` and a jump lands at `to = 102000`. The attempt at `102000` runs the §7.1 steps (reconnect if needed, pending fail-safe commands, read). If it fails, the next attempts are at `104000`, `108000`, `116000`, … — the same offsets as if `device-error` had been entered at `102000`. `failures` keeps rising and no new `device-error` event is logged. If it succeeds, the recovery of §7.1 applies.

### 3.3 Validity

Both commands require `--test-clock`. `ms` must be a positive integer `<= 604800000` (7 days). Otherwise the reply is `E_BAD_ARGS` with `field: "ms"`.

## 4. Processes, flags and lifecycle

### 4.1 Daemon

```
node dist/daemon.js --socket <path> --state <dir> --device <path> [--test-clock <epochMs>]
```

| flag | meaning |
|---|---|
| `--socket` | UNIX socket the daemon listens on for clients. Required. Keep it short (macOS limits it to 104 bytes). |
| `--state` | directory for `config.json`, `state.json`, `events.jsonl`. Required. Created (with parents) if it does not exist. |
| `--device` | UNIX socket of the battery device. Required. |
| `--test-clock` | integer epoch ms; start the injectable clock at this time. Optional. |

A missing or malformed flag: message on stderr, exit 2.

**Startup order:**

1. Parse the flags (each flag is `--name` followed by its value).
2. Create the state directory. Load `config.json` and `state.json` (§11), including corruption handling.
3. Open the client socket, in this order: if the socket path exists, try to connect to it and send `{"id":1,"cmd":"status"}`. If a complete line comes back within 500 ms of real time, another daemon is alive: close the probe connection, print an error to stderr and exit 1. If the connect fails (`ECONNREFUSED`, `ENOENT`) or nothing answers within 500 ms, unlink the file and listen on the path.
4. Do the first device read and the first policy pass (`k = 0` of the poll grid). This is a normal poll (§6). Clients may connect from step 3 onward and will see phase `starting` until a reading is good.

Without `--test-clock`, keep polling every 2000 ms of real time after step 4.

**Exit codes:** 0 after SIGTERM or SIGINT; 1 for a live socket on the path or any other fatal startup error; 2 for bad flags.

**Shutdown.** On SIGTERM or SIGINT:

1. Send `charge on` and then `adapter on` to the device, best effort, even if the last good reading already showed both on, and even if the daemon is paused or in `device-error`. Each has a 500 ms real-time timeout; a failure is ignored.
2. Flush the event log.
3. Remove the socket file (only the one this daemon created).
4. Exit 0, within 2 s of real time in total.

No event is logged for shutdown. If the device socket is already gone, the hand-back commands fail and are skipped.

### 4.2 CLI

```
node dist/cli.js [--socket <path>] [--json] <command> ...
```

- `--socket` defaults to `/tmp/ballast.sock`. The two flags may appear anywhere on the line; they are taken out before the command is read.
- `--json` prints exactly `JSON.stringify(result)` on one stdout line, nothing else.
- Without `--json`, print a human-readable form (free-form, not tested).
- Exit codes: `0` success; `2` bad usage (unknown command, wrong argument shape — §13); `3` cannot connect (socket missing, refused, or no answer to the connect) with a short message on stderr; `4` the daemon replied with an error (the error's `message` goes to stderr, nothing on stdout).

## 5. Device protocol (the daemon is the client)

The daemon connects to the `--device` socket. One JSON object per line, `\n` terminated. Requests are `{id, op, ...}`; replies are `{id, ok, ...}`. Every request waits at most **500 ms of real time** for its reply. Only one device request is in flight at a time. `id` is the daemon's own integer counter, starting at 1 and rising by 1 for every request.

Three ops:

| op | request | reply |
|---|---|---|
| `read` | `{"id": 7, "op": "read"}` | `{"id": 7, "ok": true, "seq": 42, "level": 58, "raw": 55.4, "plugged": true, "charging": false, "adapter": true, "tempC": 31.5, "adapterW": 60, "currentMa": -120}` |
| `charge` | `{"id": 8, "op": "charge", "on": true}` | `{"id": 8, "ok": true}` |
| `adapter` | `{"id": 9, "op": "adapter", "on": false}` | `{"id": 9, "ok": true}` |

`read` fields, exactly:

| field | type | meaning |
|---|---|---|
| `seq` | integer | rises on every new reading |
| `level` | integer 0–100 | displayed percent. **The policy uses `level`, never `raw`.** |
| `raw` | number | gauge percent, may be lower than `level` |
| `plugged` | boolean | external power is connected |
| `charging` | boolean | the charge control is on (this is the control, not the current flow) |
| `adapter` | boolean | the adapter control is on (this is the control, not the current flow) |
| `tempC` | finite number | battery temperature in °C |
| `adapterW` | number | adapter power in watts |
| `currentMa` | number | current; negative means discharging |

A control reply is `{"id": n, "ok": true}`. `charge {on: false}` turns charging off; `adapter {on: false}` while plugged means the battery drains (the "sailing" phase).

## 6. Polls and bad readings

A poll is exactly this, in this order:

1. **Device read** (§5), with reconnect if there is no connection.
2. **Rate update** (§9), using the phase from the previous pass.
3. **Policy pass** (§8), which may send `charge` and `adapter` commands.
4. **Schedule check** (§10.3).

When a poll's read is bad but an earlier good reading exists, steps 2 to 4 still run, on that earlier reading; the phase does not go back to `starting`. Before the first good reading, the policy sets phase `starting` and the schedule check does nothing (§10.3).

### 6.1 Connecting

If there is no device connection at the start of a poll, the daemon makes one connect attempt with a 500 ms real-time timeout. A connect failure is a bad reading with reason `connect`.

### 6.2 A reading is bad when

Checked in this order; the first match names the reason.

| condition | reason |
|---|---|
| no connection, connect failed, or the socket closed before a complete line arrived | `connect` |
| no complete line within 500 ms of real time | `timeout` (the daemon also closes the device connection; the next poll reconnects, and a late line is discarded) |
| the line is not valid JSON | `parse` |
| the reply's `ok` is `false` | `reply` |
| `ok` is missing or not `true`, or any read field is missing or of the wrong type, or `level` is outside 0–100, or `tempC` is not finite | `field` |
| the reading is stale (§6.3) | `stale` |

A line that is not a reply to the in-flight request (its `id` does not match) is discarded and the request keeps waiting for its timeout. Unsolicited lines when nothing is in flight are discarded.

### 6.3 Stale readings

Let `lastSeq` be the `seq` of the last **good** reading and `seqSince` the clock time at which that `seq` value was first seen in a good reading.

- A reading whose `seq` differs from `lastSeq` starts a new sequence: `seqSince = now`. (It need not be larger; any change counts.)
- A reading whose `seq` equals `lastSeq` is **not stale** while `now - seqSince < 10000`. It is a good reading and its values are used. `seqSince` is not moved.
- Once `now - seqSince >= 10000`, every reading with that same `seq` is stale: a bad reading with reason `stale`.

### 6.4 Failure counter

The daemon counts consecutive bad readings in `failures`. A good reading resets it to 0. `failures` is reported by `status` (§12) and keeps rising inside `device-error`.

## 7. Device error and backoff

When `failures` reaches **3 in a row** while the daemon is not already in `device-error`:

1. Set the phase to `device-error` and log `device-error {reason}` with the reason of that third bad reading.
2. Send `charge on` and then `adapter on` as a fail-safe — even if the last good reading already showed them on. These two are the only commands exempt from the send-only-on-change rule of §8.2. Each has a 500 ms timeout; a failed one stays pending and is retried at the next attempt.

Then the daemon leaves `device-error` only on a good reading. The poll that triggers the error ends there: no rate update, no policy pass, no schedule check.

### 7.1 Backoff attempts

Entering `device-error` at clock time `E` sets the first attempt at `E + 2000`. When an attempt fails, the next one is scheduled that much later than the failed one: +4000, then +8000, +16000, +32000, and +60000 for every attempt after that:

| attempt | clock time |
|---|---|
| 1 | E + 2000 |
| 2 | E + 6000 |
| 3 | E + 14000 |
| 4 | E + 30000 |
| 5 | E + 62000 |
| 6 | E + 122000 |
| 7 | E + 182000 |

While in `device-error` these attempt instants **replace** the regular poll instants: the daemon neither polls nor runs the policy nor runs the schedule check at poll instants. No schedule work happens in `device-error` at all: a `clock.advance` skips its closing schedule check (§3.1), and a `clock.jump` runs no schedule check and skips its reconciliation (§3.2, §10.3).

Each attempt, in order:

1. If there is no device connection, make one connect attempt (500 ms real-time timeout). A failure is the attempt's bad reading, reason `connect`.
2. Send any pending fail-safe commands (charge first, then adapter).
3. `read`, judged by §6.2. The reply updates `failures` (and keeps rising) and `lastOkAt` when good.

A good reply ends the error:

1. Log `device-ok` (no extra fields).
2. `failures = 0`; the phase leaves `device-error` at once.
3. Run the policy pass at once on this reading (§8).
4. Regular polling resumes: the next poll is the next regular poll instant of the grid that is after this attempt. The backoff is forgotten.

An attempt does not run the schedule check.

**A jump that lands during an error.** `clock.jump` while in `device-error` runs one attempt at the landing time `to` (§3.2). That attempt restarts the backoff schedule, exactly as if `device-error` had been entered at `to`: if it fails, the following attempts are at `to + 2000`, `to + 6000`, `to + 14000`, … and so on down the table, `failures` keeps rising, and no new `device-error` event is logged. If it succeeds, the recovery above applies and the next regular poll is the next grid instant after `to`.

## 8. Modes, phases and the policy

### 8.1 Modes

| mode | meaning |
|---|---|
| `hold` | hold `level` near `target` (integer 20–100, default 60) |
| `full` | charge to 100, then hold at 100 |
| `topup` | a scheduled charge to `topupTarget`; entered only by the schedule |
| `pause` | hands off to the platform: charging and adapter on, no further commands |

`mode topup` from a client is `E_STATE`.

### 8.2 Phases

The phase is exactly one of these strings: `charging`, `holding`, `sailing`, `on-battery`, `paused`, `heat-hold`, `device-error`, `starting`. It starts as `starting`.

A phase change is logged as `phase {phase, prev}` and pushed to subscribers.

**Wanted commands.** Each phase wants a pair of control values:

| phase | wants |
|---|---|
| `charging` | charge on, adapter on |
| `holding` | charge off, adapter on |
| `sailing` | charge off, adapter off |
| `heat-hold` | charge off, adapter on |
| `on-battery` | nothing (no commands at all) |
| `paused` | charge on, adapter on, once (§8.4) |
| `starting` | nothing |
| `device-error` | the fail-safe of §7 |

**Known control state.** The daemon keeps what it knows the device's two controls to be. The known state is the `charging` and `adapter` of the latest good reading, updated by every control command the device acknowledges (`ok: true`), and replaced by the next good reading.

Send a command only when the wanted value differs from the known state, **charge first, then adapter**, each waiting for its reply before the next. Commands are never combined into one line. A command that fails or times out leaves the known state unchanged, so the next pass that wants it sends it again. Two passes in a row that want different values both reach the device even when no reading came in between, and nothing crashes.

The fail-safe commands of §7 and the shutdown hand-back of §4.1 are always sent, even when the known state already matches; each one still updates the known state when the device acknowledges it.

Example: the latest good reading reports `charging: true`, `adapter: true` and level 70; the pass sails (70 > 60 + 2), so the daemon sends `charge off` and then `adapter off`. The device acknowledges both, so the known state is now charge off, adapter off. Before the next reading arrives, a client sends `mode full`; the follow-up policy pass (§8.5) wants charge on and adapter on, both differ from the known state, so both commands are sent, and acknowledged, before the reply.

### 8.3 The policy pass

Run these checks in order and stop at the first that applies.

1. **No good reading yet.** Phase `starting`. No commands.
2. **A top-up or a full charge ends on unplug** (both are about `plugged`, so they come here): if `plugged` is false and the mode is `full` and this full charge has reached 100, set mode = `prevMode` (§8.5) and clear the "reached 100" flag. If `plugged` is false and a top-up is running and its level has reached `topupTarget`, end the top-up with reason `unplug` (§10.5).
3. **Pause.** If mode is `pause`: phase `paused`. If the previous phase was not already `paused`, send the wanted pair (charge on, adapter on), each only if it differs; otherwise send nothing.
4. **Not plugged.** Phase `on-battery`, no commands.
5. **Heat guard.** Keep a flag `heated` (false at startup). Set it when `tempC >= 40.0`; clear it when `tempC <= 37.0`; in between it keeps its value. If `heated`, phase `heat-hold`, send charge off and adapter on as needed, and leave the band memory (§8.6) untouched. The heat guard applies in `hold`, `full` and `topup`, and it overrides the band action.
6. **`hold`** → band action of §8.6 with `T = target`.
7. **`full`** → §8.7.
8. **`topup`** → band action of §8.6 with `T = topupTarget` and the sail branches removed.

`device-error` outranks all of this: while the daemon is in `device-error` no policy pass runs at all.

### 8.4 Pause

Entering the pause phase sends charge on and adapter on once, each only if it differs from the known state (§8.2). After that the daemon sends **no commands at all** while the phase stays `paused`, even if the device changes its controls. A failed pause command is not retried. When the phase leaves `paused` and later comes back, the commands are sent again.

### 8.5 Mode changes

Two things other than the client change the mode: the schedule (top-up start) and unplug rules. `prevMode` is the mode the daemon returns to.

| trigger | prevMode | mode | events |
|---|---|---|---|
| client `mode hold` / `full` / `pause` | see below | the requested mode | `mode {mode, prev}` if the mode changed, then the follow-up pass's `phase` |
| schedule starts a top-up | the mode in force just before | `topup` | `topup-start`, then `mode`, then the follow-up pass's `phase` |
| top-up ends with reason `leave` or `unplug` | unchanged | `prevMode` | `topup-end`, then `mode`, then the follow-up pass's `phase` |
| top-up cancelled by a client `mode` command | see below | the requested mode | `topup-end`, then `mode`, then the follow-up pass's `phase` |
| full reaches 100 and is then unplugged | unchanged | `prevMode` | `mode`, then the `phase` of the same pass |

Rules for a client `mode` command:

- If a top-up is running, it ends first with reason `cancelled`; the mode returns to the top-up's `prevMode`; call that the **base**.
- Otherwise the base is the current mode.
- If the requested mode is `full` and the base is not `full`, `prevMode = base`.
- The mode becomes the requested one. A `mode` command for the mode already in force changes nothing and logs no event.

`mode hold <target>` with the mode already `hold` is the one exception, and only when the target differs: it changes only the target — `state.json` is written, no event is logged (there is no target event), and a policy pass runs at once on the same terms as any other mode change (see below), so the new band applies before the reply. With the same target the command changes nothing.

The initial `prevMode` is `hold`.

**A mode change takes effect at once.** When the mode changes outside a policy pass — a client `mode` command, or a top-up start or end in the schedule check — the daemon runs a policy pass right after it, before it replies or moves on, so `status` already shows the new phase and the commands for the new mode have been sent. Inside a policy pass, the pass simply continues with the new mode. This does not apply while the daemon is in `device-error` or has no good reading yet. The follow-up pass appends its events after the ones that caused it: a top-up start logs `topup-start`, `mode`, then `phase`.

`hold` keeps its `target` when the command carries no target. A target outside 20–100 or not an integer is `E_BAD_ARGS` with `field: "target"`; a `target` given with `full` or `pause` is also `E_BAD_ARGS` with `field: "target"`.

### 8.6 Band actions (hold, and topup without the sail branches)

`L` is the latest good `level`, `T` the target. The daemon remembers the action it took on the previous band evaluation, one of `sail`, `charge`, `hold`, or `none` at startup. The bands are sticky: inside the band the previous action is kept.

For `hold`, in this order:

| previous action | condition | action | phase |
|---|---|---|---|
| `sail` | `L > T` | sail | `sailing` |
| `charge` | `L < T` | charge | `charging` |
| anything | `L > T + 2` | sail | `sailing` |
| anything | `L <= T - 5` | charge | `charging` |
| anything | otherwise | hold | `holding` |

For `topup`, the two sail rows are removed:

| previous action | condition | action | phase |
|---|---|---|---|
| `charge` | `L < T` | charge | `charging` |
| anything | `L <= T - 5` | charge | `charging` |
| anything | otherwise | hold | `holding` |

With `T = 60`: from a fresh start it sails above 62 and charges at or below 55, and holds in between; once sailing it stays sailing while `L > 60`; once charging it stays charging while `L < 60`.

The memory is updated to the action taken. Only the `hold` and `topup` band evaluations read and write it; `full`, `pause`, `heat-hold`, `on-battery` and `device-error` leave it unchanged. It is not persisted, so it is `none` after a restart.

Worked example: `hold` with `T = 60`, plugged, a comfortable temperature, and the device reporting the controls it was sent.

| poll | `L` | previous | action | phase | commands sent |
|---|---|---|---|---|---|
| 1 | 50 | none | charge | `charging` | `charge on`, `adapter on` |
| 2 | 58 | charge | charge | `charging` | none |
| 3 | 66 | charge | sail | `sailing` | `charge off`, `adapter off` |
| 4 | 61 | sail | sail | `sailing` | none |
| 5 | 58 | sail | hold | `holding` | `adapter on` |
| 6 | 54 | hold | charge | `charging` | `charge on` |

### 8.7 Full mode

While `L < 100`: charge on, adapter on, phase `charging`. Once `L >= 100`: set the "reached 100" flag, charge off, adapter on, phase `holding`. If `L` later drops below 100 the daemon charges again, phase `charging`.

Unplugging after 100 returns to `prevMode` (§8.3 step 2). Unplugging before 100 keeps the mode; the phase is `on-battery` and charging resumes when plugged in again. The "reached 100" flag is cleared when the mode leaves `full`.

## 9. Charge rate

The daemon estimates how fast the level rises while charging, in percent per minute, as an EWMA.

State: `ewma` (number or null, initially null) and `updates` (integer, initially 0), plus a mark `(markTime, markLevel)`.

- When the phase becomes `charging` during a policy pass, set the mark to `(now, level)`. Leaving `charging` clears the mark. Neither touches `ewma` or `updates`.
- On every poll, before the policy pass, if the phase (from the previous pass) is `charging` **and** the device is plugged **and** `level` is higher than at the previous poll, take a sample:

  `sample = (level - markLevel) / ((now - markTime) / 60000)` (percent per minute)

  Then `ewma = (updates == 0) ? sample : 0.2 * sample + 0.8 * ewma`, `updates += 1`, and move the mark to `(now, level)`.
- The rate the schedule uses is `ewma` when `updates >= 3`, otherwise `defaultRatePctPerMin`.

A `clock.jump` ends with a normal poll, so if the level rose across the jump while the phase was `charging`, the next sample spans the whole jump. A jump does not reset the mark.

Example, target 70, `defaultRatePctPerMin` 1.0, phase `charging` throughout, level unchanged at every poll not listed:

| clock | level | sample | ewma | updates |
|---|---|---|---|---|
| 0 | 60 (becomes charging) | — | null | 0 |
| 60000 | 61 | 1.0 | 1.0 | 1 |
| 180000 | 64 | 1.5 | 1.1 | 2 |
| 240000 | 65 | 1.0 | 1.08 | 3 |

From the third update on, the rate is 1.08 %/min.

## 10. Schedule

### 10.1 Config

| key | type and range | default |
|---|---|---|
| `timezone` | string, a valid IANA zone (anything `Intl.DateTimeFormat` accepts as `timeZone`) | `UTC` |
| `leave` | object; keys `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun` with value `"HH:MM"` (`00:00`–`23:59`, 24-hour) | `{}` |
| `topupTarget` | integer 50–100 | 90 |
| `minLeadMin` | integer 0–240 | 15 |
| `defaultRatePctPerMin` | number `> 0` and `<= 10` | 1.0 |

`leave` is not settable through `config.set`; it is set with `schedule.set` (§12.3).

### 10.2 Leave instants and the lead

A **leave instant** is one configured `"HH:MM"` on one local calendar date in `timezone`. Compute it like this:

> The leave instant of date `D` and wall time `W` is the earliest clock instant whose local wall-clock reading in the zone is on date `D` and is at or after `W`.

That single rule gives all three cases:

- a normal day: exactly `W` local;
- a wall time that does not exist (spring forward): the instant of the jump, that is the first valid minute after it;
- a wall time that happens twice (fall back): the first occurrence.

Worked examples (epoch ms, verified):

| zone | local date | leave | instant | local reading |
|---|---|---|---|---|
| `Europe/Berlin` | 2026-12-14 (mon) | `07:30` | `1797229800000` | 2026-12-14 07:30 CET |
| `Europe/Berlin` | 2026-03-29 (sun) | `02:30` | `1774746000000` | 2026-03-29 03:00 CEST (02:30 does not exist) |
| `Europe/Berlin` | 2026-10-25 (sun) | `02:30` | `1792888200000` | 2026-10-25 02:30 CEST (first of two) |
| `America/New_York` | 2026-03-08 (sun) | `02:30` | `1772953200000` | 2026-03-08 03:00 EDT |
| `America/New_York` | 2026-11-01 (sun) | `01:30` | `1793511000000` | 2026-11-01 01:30 EDT (first of two) |
| `Asia/Kathmandu` | 2026-12-14 (mon) | `07:30` | `1797212700000` | 2026-12-14 07:30 +05:45 |
| `UTC` | 2026-12-14 (mon) | `07:30` | `1797233400000` | 2026-12-14 07:30 UTC |

**The next leave.** Take the local dates of `now` and the seven days after it (eight dates). For each configured weekday, compute its leave instant; keep the earliest that is **strictly after `now`**. This always exists when `leave` is not empty.

**The lead.** With `rate` from §9 and the latest good `level`:

```
leadMin = level >= topupTarget ? minLeadMin
                              : max(minLeadMin, ceil((topupTarget - level) / rate))
startAt = leaveAt - leadMin * 60000
```

`ceil` is the mathematical ceiling. With `Europe/Berlin`, `leave.mon = "07:30"`, `topupTarget` 90, level 50, rate 1.0: `leadMin = 40`, so `startAt = 1797227400000` (06:50 local) for the leave at `1797229800000`. With rate 2.0 the lead is 20 and `startAt = 1797228600000` (07:10 local). With level 88 the lead is `minLeadMin`, 15.

### 10.3 Schedule check

Runs at the end of every poll and once at the end of every `clock.advance`. It does nothing while there is no good reading yet, and nothing at all while the daemon is in `device-error`: no schedule work happens in that phase. A leave whose start passed during `device-error` is picked up by the first schedule check after recovery — it starts the top-up at once when that check still runs before the leave instant, and is not started if the leave instant has passed too.

Let `L` be the next leave (§10.2), `S` its `startAt`.

1. If a top-up is running and `now >= leaveAt`: end it with reason `leave` (§10.5).
2. If no top-up is running and `L` exists and `L.leaveAt` has not been handled yet, and `now >= S` and `now < L.leaveAt`: mark `L.leaveAt` handled, then
   - if `plugged`: start the top-up;
   - else: log `skipped {leaveAt}` and set `lastSchedule = {leaveAt, result: "skipped"}`.

A leave instant is handled at most once per daemon run: the daemon keeps an in-memory set of handled instants, seeded at startup with `lastSchedule.leaveAt` when `lastSchedule` is not null. That is what stops a top-up from starting or a leave from being skipped twice after a restart.

`startAt` may be in the past and `L` may still be upcoming; the check then starts the top-up at once, which is correct.

### 10.4 Jump reconciliation

After `clock.jump`, with `from` the clock before the jump and `to` after it:

1. If there is no good reading, or a top-up is running, or the daemon is in `device-error`, do nothing.
2. Take every configured leave instant of the local dates from 8 days before `from` to 8 days after `to`. For each, compute `S` with the current level and rate (§10.2). Keep those with `from < S <= to`; let `L` be the one with the largest `S`. If there is none, do nothing.
3. Mark `L.leaveAt` handled.
4. If `to < L.leaveAt`: start the top-up now (§10.5) if `plugged`; otherwise log `skipped` and set `lastSchedule = {leaveAt, result: "skipped"}`.
5. Else (`L.leaveAt <= to`, the leave also passed): log `missed {leaveAt}`, set `lastSchedule = {leaveAt, result: "missed"}`, and do not start anything.

Leave instants inside the window other than `L` cause no event.

### 10.5 The top-up

**Start.** Mark the leave handled, `prevMode = the mode in force`, mode = `topup`, log `topup-start {leaveAt, startAt}` then `mode` if the mode changed, and run a policy pass at once (§8.5). The pass's `phase` event, if it has one, is appended after the `mode` event.

**End.** Three reasons:

| reason | when | `lastSchedule.result` | mode |
|---|---|---|---|
| `leave` | a schedule check finds `now >= leaveAt` | `done` | `prevMode` |
| `unplug` | unplugged after the level reached `topupTarget` | `done` | `prevMode` |
| `cancelled` | a client `mode` command | `cancelled` | the requested mode (§8.5) |

Log `topup-end {leaveAt, reason}`, set `lastSchedule = {leaveAt, result}`, write `state.json`, then log `mode` and run a policy pass at once (§8.5) when the mode changed; the pass's `phase` event, if any, comes after the `mode` event.

**Level tracking.** During a top-up, note whether `level >= topupTarget` was ever seen; that is what the `unplug` rule uses. Clear it when the top-up ends. Unplugging before the top-up reaches `topupTarget` does not end it: the phase becomes `on-battery` and the top-up carries on.

## 11. Persistence

All three files live in `--state`. `config.json` and `state.json` are created at startup when missing; `events.jsonl` is created (empty) at startup when missing.

### 11.1 `config.json`

```json
{
  "timezone": "Europe/Berlin",
  "leave": {"mon": "07:30", "fri": "18:00"},
  "topupTarget": 90,
  "minLeadMin": 15,
  "defaultRatePctPerMin": 1.0
}
```

`leave` holds only the days that are set. The daemon writes `config.json` at startup when it does not exist (with the defaults of §10.1), and after every change.

### 11.2 `state.json`

```json
{
  "mode": "hold",
  "prevMode": "hold",
  "target": 60,
  "rate": {"ewma": 1.08, "updates": 3},
  "lastSchedule": {"leaveAt": 1797229800000, "result": "done"}
}
```

| field | values |
|---|---|
| `mode` | `hold`, `full`, `topup`, `pause` |
| `prevMode` | `hold`, `full`, `topup`, `pause` |
| `target` | integer 20–100 |
| `rate.ewma` | number or null, stored unrounded |
| `rate.updates` | integer `>= 0` |
| `lastSchedule` | null, or `{leaveAt, result}` with `result` one of `done`, `skipped`, `missed`, `cancelled` |

Defaults: `{"mode": "hold", "prevMode": "hold", "target": 60, "rate": {"ewma": null, "updates": 0}, "lastSchedule": null}`.

Write it at startup when it does not exist, and on every change of `mode`, `prevMode`, `target`, `rate` or `lastSchedule`.

A top-up does not survive a restart: if the loaded `mode` is `topup`, the daemon starts in the loaded `prevMode` instead.

### 11.3 Atomic writes

A write goes to a temporary file in the same directory, is flushed to disk (`fsync`), and is then renamed over the target. A crash at any moment leaves either the old or the new file, never a half-written one. Leftover temporary files are harmless; ignore them at startup.

### 11.4 Corrupt files

At startup, a file that does not parse, or that parses but fails validation, is renamed to `<name>.corrupt-<n>`, where `n` is the smallest integer `>= 1` for which `<name>.corrupt-<n>` does not exist (`config.json.corrupt-1`, then `-2`, …). Defaults are used and a warning is added:

```json
{"code": "corrupt-file", "file": "config.json", "movedTo": "config.json.corrupt-1"}
```

`status.warnings` lists these objects; it is an empty array when there are none, and the list lives for the daemon's lifetime. Each warning is also logged as a `warning` event. A missing file is not a warning.

**Validation.** `config.json` must be a JSON object.

| file content | result |
|---|---|
| `{"timezone": "UTC"}` | kept: every absent key takes its default (§10.1) — here `leave` `{}`, `topupTarget` 90, `minLeadMin` 15, `defaultRatePctPerMin` 1.0 — and there is no warning |
| `{"topupTarget": 10}` | corrupt: `topupTarget` is outside 50–100; a wrong type such as `"90"` is corrupt too |
| `{"leave": {"xyz": "07:30"}}` | corrupt: `xyz` is not a weekday |
| `{"leave": {"mon": "7:30"}}` | corrupt: `7:30` is not `"HH:MM"` |
| `{"timezone": "UTC", "colour": "red"}` | kept: `colour` is an unknown top-level key and is ignored |

So: an absent known key is filled with its default and the file is kept; a present known key with the wrong type or a value outside its range in §10.1 makes the whole file corrupt; a `leave` key that is not one of the seven weekdays, or a `leave` value that is not a valid `"HH:MM"`, makes the whole file corrupt; unknown top-level keys are ignored.

`state.json` must be a JSON object in which **every** field is required: `mode` (a known mode), `prevMode` (a known mode), `target` (an integer 20–100), `rate` (an object whose `ewma` is null or a finite number and whose `updates` is an integer `>= 0`) and `lastSchedule` (null or a valid `{leaveAt, result}`). A missing or invalid field makes the whole file corrupt, and the defaults of §11.2 are used.

| file content | result |
|---|---|
| `{"mode": "hold", "prevMode": "hold", "target": 60, "rate": {"ewma": null, "updates": 0}}` | corrupt: `lastSchedule` is missing |
| `{"mode": "hold", "prevMode": "hold", "target": 60, "rate": {"ewma": "fast", "updates": 0}, "lastSchedule": null}` | corrupt: `ewma` is not a number |
| a valid state file plus `"note": "hi"` | kept: `note` is an unknown key and is ignored |

### 11.5 `events.jsonl`

One JSON object per line, appended as things happen:

```json
{"t": 1797163400000, "type": "phase", "phase": "holding", "prev": "charging"}
```

`t` is the daemon's clock time in epoch ms. The exact fields per type:

| type | extra fields |
|---|---|
| `mode` | `mode`, `prev` |
| `phase` | `phase`, `prev` |
| `topup-start` | `leaveAt`, `startAt` |
| `topup-end` | `leaveAt`, `reason` |
| `skipped` | `leaveAt` |
| `missed` | `leaveAt` |
| `device-error` | `reason` |
| `device-ok` | none |
| `config` | `key`, `value` |
| `warning` | `code`, `file` |

Examples:

```json
{"t": 1797163400000, "type": "mode", "mode": "topup", "prev": "hold"}
{"t": 1797163400000, "type": "topup-start", "leaveAt": 1797229800000, "startAt": 1797227400000}
{"t": 1797229800000, "type": "topup-end", "leaveAt": 1797229800000, "reason": "leave"}
{"t": 1797229800000, "type": "device-error", "reason": "timeout"}
{"t": 1797229800000, "type": "device-ok"}
{"t": 1797229800000, "type": "config", "key": "topupTarget", "value": 85}
{"t": 1797229800000, "type": "warning", "code": "corrupt-file", "file": "config.json"}
```

`config` events carry `key` `leave.<day>` (for `schedule.set`) or a config key, and the new value. Only real changes are logged.

**Order inside one poll or command.** Events are appended in the order the work happens; they are never grouped by type. Within a poll: first the events of the read (`device-error` / `device-ok`), then the events of the policy pass (a `mode` from an unplug rule, then its `phase`), then the events of the schedule check. A top-up start or end logs `topup-start` / `topup-end`, then `mode`, then the `phase` (if any) from the follow-up policy pass (§8.5). A client command logs its own events in the order the work happens; for `mode` during a top-up that is `topup-end`, `mode`, then the `phase` of the follow-up pass.

Worked example: a poll at clock `1797228000000` whose policy pass changes the phase and whose schedule check then starts a top-up (its `startAt` is `1797227400000` and its leave is `1797229800000`). Mode `hold`, target 60, `topupTarget` 90, level 70, the band memory `none`, the phase `holding` before the poll.

```json
{"t": 1797228000000, "type": "phase", "phase": "sailing", "prev": "holding"}
{"t": 1797228000000, "type": "topup-start", "leaveAt": 1797229800000, "startAt": 1797227400000}
{"t": 1797228000000, "type": "mode", "mode": "topup", "prev": "hold"}
{"t": 1797228000000, "type": "phase", "phase": "charging", "prev": "sailing"}
```

The first `phase` comes from the policy pass (70 > 62, so hold sails). The schedule check then starts the top-up and logs `topup-start` and `mode`. The follow-up pass of the new `topup` mode logs the second `phase`: with the sail branches gone and 70 <= 90 - 5, it charges.

**Rotation.** Before appending a line, if the append would make `events.jsonl` larger than 1048576 bytes, rotate first: delete `events.3.jsonl` if it exists, rename `events.2.jsonl` to `events.3.jsonl`, `events.1.jsonl` to `events.2.jsonl`, `events.jsonl` to `events.1.jsonl`. Then append to a fresh `events.jsonl`. So at most `.1` to `.3` are kept, newest first.

## 12. Client protocol (the daemon is the server)

### 12.1 Framing

One JSON object per line, `\n`-terminated. A trailing `\r` is stripped. A line that is empty after that is ignored and gets no reply.

- Every other line gets exactly one reply, and replies on one connection come in request order, also when several requests arrive in one write.
- The daemon serves at least 64 concurrent connections and never refuses a client.
- If 65536 bytes have arrived for the current line with no `\n`, the daemon replies `{id: null, ok: false, error: {code: "E_TOO_LARGE", ...}}`, discards the rest of the line, and closes that connection.
- Commands from all connections are handled one at a time; the daemon never runs two polls at once. A client that disconnects is dropped silently, and a failed write to it is ignored.
- On a subscribed connection, event lines and replies share the socket and arrive in the order they happen: an event can land between a request and its reply. Tell them apart by `event` and `ok`.

Request: `{"id": 1, "cmd": "status", "args": {}}`. `id` may be any JSON value and is echoed back; when it is absent the reply's `id` is `null`. `args` may be absent or `null` (same as `{}`); a non-object `args` is `E_BAD_ARGS` with `field: "args"`; unknown arguments are ignored. `cmd` must be a string, else `E_BAD_ARGS` with `field: "cmd"`.

Reply: `{"id": 1, "ok": true, "result": …}` or `{"id": 1, "ok": false, "error": {"code": "E_BAD_ARGS", "message": "…", "field": "target"}}`.

- `message` is a short human-readable string; this spec does not fix its wording.
- `field` is present on `E_BAD_ARGS` and names the argument at fault.

### 12.2 Error codes

| code | when |
|---|---|
| `E_PARSE` | the line is not valid JSON, or not a JSON object. `id` is `null`; the connection stays open. |
| `E_UNKNOWN_CMD` | `cmd` is a string that is not one of the commands below |
| `E_BAD_ARGS` | a missing or non-string `cmd`, or an argument of the wrong type or out of range, or an unknown config key |
| `E_TOO_LARGE` | the line exceeded 65536 bytes; reply, then close |
| `E_VERSION` | `hello` with a version other than 1 |
| `E_STATE` | the command is not allowed in the current state: `mode topup` from a client |

### 12.3 Commands and replies

Every command's success result is listed here exactly; nothing else may be added to it.

#### `hello`

`{"id": 1, "cmd": "hello", "args": {"version": 1}}`

```json
{"id": 1, "ok": true, "result": {"version": 1, "daemon": "ballast"}}
```

`version` must be the integer 1; another integer is `E_VERSION`; missing or not an integer is `E_BAD_ARGS` with `field: "version"`. Clients work without `hello` too (version 1 is assumed).

#### `status`

```json
{"id": 2, "cmd": "status"}
```

```json
{"id": 2, "ok": true, "result": {
  "mode": "hold",
  "phase": "holding",
  "target": 60,
  "level": 58,
  "plugged": true,
  "tempC": 31.5,
  "next": {"leaveAt": 1797229800000, "startAt": 1797227400000, "target": 90},
  "warnings": [],
  "device": {"ok": true, "failures": 0, "lastOkAt": 1797163400000}
}}
```

| field | value |
|---|---|
| `mode` | current mode, `topup` included |
| `phase` | current phase (§8.2) |
| `target` | the hold target, always an integer |
| `level`, `plugged`, `tempC` | from the latest good reading; all three are `null` before the first good reading |
| `next` | `{leaveAt, startAt, target}`, computed as in §10.2 with `target` = `topupTarget`, or `null` when there is no good reading yet or `leave` is empty |
| `warnings` | `[]`, or the corrupt-file warnings of §11.4 |
| `device.ok` | `true` if the most recent read attempt produced a good reading, else `false` |
| `device.failures` | consecutive bad readings |
| `device.lastOkAt` | clock time of the latest good reading, or `null` |

`status` never talks to the device. It reports what the last poll left behind.

#### `mode`

`{"id": 3, "cmd": "mode", "args": {"mode": "hold", "target": 70}}`

```json
{"id": 3, "ok": true, "result": {"mode": "hold", "target": 70}}
```

`{"id": 4, "cmd": "mode", "args": {"mode": "full"}}`

```json
{"id": 4, "ok": true, "result": {"mode": "full", "target": 60}}
```

The result is always `{"mode": <the mode now in force>, "target": <the current hold target>}`, for `hold`, `full` and `pause` alike.

`args.mode` must be `hold`, `full` or `pause`; anything else is `E_BAD_ARGS` with `field: "mode"`, except `topup`, which is `E_STATE`. `args.target` is optional, only valid with `hold`, an integer 20–100.

#### `config.get`

Whole config:

```json
{"id": 4, "cmd": "config.get"}
```

```json
{"id": 4, "ok": true, "result": {
  "timezone": "Europe/Berlin",
  "leave": {"mon": "07:30"},
  "topupTarget": 90,
  "minLeadMin": 15,
  "defaultRatePctPerMin": 1.0
}}
```

One key (`timezone`, `leave`, `topupTarget`, `minLeadMin`, `defaultRatePctPerMin`):

```json
{"id": 5, "cmd": "config.get", "args": {"key": "topupTarget"}}
```
```json
{"id": 5, "ok": true, "result": {"key": "topupTarget", "value": 90}}
```

An unknown key is `E_BAD_ARGS` with `field: "key"`.

#### `config.set`

```json
{"id": 6, "cmd": "config.set", "args": {"key": "topupTarget", "value": 85}}
```
```json
{"id": 6, "ok": true, "result": {"key": "topupTarget", "value": 85}}
```

Keys and ranges are the ones in §10.1. `leave` is not settable here. An unknown key, or `leave`, is `E_BAD_ARGS` with `field: "key"`. A value of the wrong type or outside the range is `E_BAD_ARGS` with `field: "value"`. The new value is in force at once for `status` and for the next policy pass, `config.json` is written, and a `config` event is logged if the value changed. The command does not run a policy pass or a schedule check by itself.

#### `schedule.get`

```json
{"id": 7, "cmd": "schedule.get"}
```
```json
{"id": 7, "ok": true, "result": {
  "timezone": "Europe/Berlin",
  "leave": {"mon": "07:30"},
  "next": {"leaveAt": 1797229800000, "startAt": 1797227400000, "target": 90}
}}
```

`next` has the same meaning and the same `null` cases as in `status`.

#### `schedule.set`

`{"id": 8, "cmd": "schedule.set", "args": {"leave": {"mon": "07:30", "fri": null}}}`

```json
{"id": 8, "ok": true, "result": {
  "timezone": "Europe/Berlin",
  "leave": {"mon": "07:30"},
  "next": {"leaveAt": 1797229800000, "startAt": 1797227400000, "target": 90}
}}
```

`args.leave` must be an object (else `E_BAD_ARGS` with `field: "leave"`). Keys are the seven weekdays; any other key is `E_BAD_ARGS` with `field: "leave.<key>"`. A value must be `"HH:MM"` with `00:00`–`23:59` or `null`; anything else is `E_BAD_ARGS` with `field: "leave.<day>"`. Days not mentioned keep their value, `null` removes a day. The result has the same shape as `schedule.get`. `config.json` is written, and one `config` event per changed day is logged with key `leave.<day>` and the new value (`"07:30"` or `null`). Like `config.set`, it does not run a policy pass or a schedule check by itself.

#### `log`

`{"id": 9, "cmd": "log", "args": {"n": 5}}`

```json
{"id": 9, "ok": true, "result": {"events": [
  {"t": 1797163400000, "type": "config", "key": "topupTarget", "value": 85},
  {"t": 1797165000000, "type": "phase", "phase": "charging", "prev": "holding"}
]}}
```

`n` is optional, an integer 1–1000, default 20; anything else is `E_BAD_ARGS` with `field: "n"`. The result is the last `n` events, oldest first, read across `events.jsonl` and the rotated files, exactly as they are on disk.

#### `subscribe`

`{"id": 10, "cmd": "subscribe"}` → `{"id": 10, "ok": true, "result": {"subscribed": true}}`

After a `subscribe`, the connection also receives pushed events. Subscribing twice changes nothing and replies the same.

#### `clock.advance`, `clock.jump`

`{"id": 11, "cmd": "clock.advance", "args": {"ms": 5000}}` → `{"id": 11, "ok": true, "result": {"now": 1005000}}`

See §3.1, §3.2 and §3.3. The reply comes after every poll, reconciliation and schedule check has run.

### 12.4 Pushed events

A subscribed connection receives each event as one line: the `events.jsonl` line with `type` replaced by `event`. Only these six types are pushed; `skipped`, `missed`, `config` and `warning` are logged but not pushed.

```json
{"event": "phase", "phase": "charging", "prev": "holding", "t": 1797165000000}
{"event": "mode", "mode": "topup", "prev": "hold", "t": 1797165000000}
{"event": "topup-start", "leaveAt": 1797229800000, "startAt": 1797227400000, "t": 1797165000000}
{"event": "topup-end", "leaveAt": 1797229800000, "reason": "leave", "t": 1797229800000}
{"event": "device-error", "reason": "timeout", "t": 1797229800000}
{"event": "device-ok", "t": 1797229800000}
```

**Slow subscribers.** A subscriber is never allowed to block the daemon or another client. Events are written with a non-blocking write while the socket accepts data. Events that cannot be written yet are queued per subscriber, at most **256**. When the queue is full and a new event arrives, the oldest queued event is dropped and a counter rises. Before the next queued event is written, the subscriber gets one line

```json
{"event": "lagged", "dropped": 37}
```

with the number of events dropped since the last `lagged` line, and then the queue. `lagged` is not written to `events.jsonl`. A subscriber that keeps up never sees a `lagged` line.

## 13. CLI

```
node dist/cli.js [--socket <path>] [--json] <command> [args...]
```

| command | sent to the daemon |
|---|---|
| `status` | `status` |
| `mode hold [target]` | `mode {mode: "hold"}`, or `mode {mode: "hold", target}` when a target is given |
| `mode full` | `mode {mode: "full"}` |
| `mode pause` | `mode {mode: "pause"}` |
| `schedule show` | `schedule.get` |
| `schedule set <day> <HH:MM\|off>` | `schedule.set {leave: {<day>: "HH:MM" \| null}}` |
| `config get [key]` | `config.get` with `{key}` when given |
| `config set <key> <value>` | `config.set {key, value}` |
| `log [-n N]` | `log {n}` (default 20) |

- `config set` values are parsed as JSON when that succeeds (`85` → 85, `1.5` → 1.5, `true` → true, `"UTC"` → `"UTC"`), otherwise used as the raw string (`UTC` → `"UTC"`, `Europe/Berlin` → `"Europe/Berlin"`).
- `off` as a day value means `null`.
- The CLI checks the **shape**: a known command, `mode` one of `hold|full|pause`, a target that is a number, a weekday in `mon`..`sun`, `-n` an integer. A shape error prints usage to stderr and exits 2. Ranges and values are the daemon's business: a value the daemon rejects exits 4.
- With `--json`, print exactly `JSON.stringify(result)` on one line. On exit 4, print the error's `message` to stderr and nothing to stdout.
- `schedule show` and `config get` with no key print the whole object.

Examples:

```
$ node dist/cli.js status
mode hold  phase holding  level 58%  plugged  target 60
next leave 1797229800000, start 1797227400000, topup to 90

$ node dist/cli.js --json mode hold 70
{"mode":"hold","target":70}

$ node dist/cli.js schedule set mon 07:30
monday leave set to 07:30

$ node dist/cli.js log -n 2
1797165000000  phase  charging (was holding)
1797165000000  mode   topup (was hold)
```

The human forms above are examples only; only `--json` output and the exit codes are fixed.

## 14. Quick reference

**Config defaults:** timezone `UTC`, leave `{}`, topupTarget 90, minLeadMin 15, defaultRatePctPerMin 1.0, hold target 60.

**Numbers:** poll every 2000 ms of clock time; device reply timeout 500 ms real time; connect timeout 500 ms real time; stale after 10000 ms with an unchanged `seq`; 3 bad readings in a row start `device-error`; backoff 2000, 4000, 8000, 16000, 32000, then 60000 ms; heat on at 40.0 °C, off at 37.0 °C; hold band `T + 2` / `T - 5`; charge-rate EWMA alpha 0.2, 3 updates before it is used; client line limit 65536 bytes; event log rotation at 1048576 bytes; subscriber queue 256 events; `clock.*` limit 604800000 ms; exit 0 within 2 s of SIGTERM.

**Modes:** `hold`, `full`, `topup`, `pause`. **Phases:** `charging`, `holding`, `sailing`, `on-battery`, `paused`, `heat-hold`, `device-error`, `starting`. **Error codes:** `E_PARSE`, `E_UNKNOWN_CMD`, `E_BAD_ARGS`, `E_TOO_LARGE`, `E_VERSION`, `E_STATE`. **CLI exit codes:** 0, 2, 3, 4.

## 15. Done

`npm run build` produces both entry points. `npm test` passes. Every name, number and message shape in this file is used as given.
