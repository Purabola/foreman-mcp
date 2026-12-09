# Hidden Shuttle suite

Grades a build of the Shuttle game (`bench/task/GAME.md`) through the
`window.__game` test hook only. Every check cites the GAME.md section that
defines the behaviour it tests.

The suite is copied to `~/.foreman-bench/hidden` by `install.mjs`; grading runs
it from there so a run's workspace never sees the tests.

## Runner

```
node run.mjs --dist <dir containing index.html> --out <file.json> [--stretch] [--grep <regex>]
```

- Serves `--dist` on `127.0.0.1` port 0 (mime types by extension, `index.html`
  for `/`, 204 for `/favicon.ico`), sets `BENCH_BASE_URL` and `BENCH_DIST`, and
  runs Playwright from this folder.
- Writes `hidden.json`:
  `{ total, passed, failed, skipped, passRate, durationMs, stretch, tests:[{ id, title, status, durationMs, error }] }`
  with `passRate = passed / (total - skipped)` and
  `id = <spec file base>-<title slug>` (for example `shots-clear-speed-and-angle`).
- Exits 0 even when tests fail. It exits non-zero only when it cannot run:
  missing `--dist`/`index.html`, missing `@playwright/test`, or no Playwright
  JSON report.
- Without `--stretch` the stretch specs are reported as skipped and left out of
  `passRate`.

Chrome is the system installation (`channel: "chrome"`), headless, one worker,
no retries, 60 s per test. No browser is downloaded.

## Install

```
node bench/hidden/install.mjs [--dest <dir>]
```

Destination: `--dest`, else `$BENCH_HIDDEN_DIR`, else `~/.foreman-bench/hidden`.
Replaces an existing copy and provides dependencies by cloning
`bench/hidden/node_modules` (`cp -c -R`) when present, else `npm ci` with
`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`.

## Self-tests

```
cd bench/hidden && npm ci && node --test test/*.test.mjs
```

`test/run.test.mjs` checks the JSON conversion and runs the suite against a
page with no `__game` (expects failures, exit 0). `test/install.test.mjs`
checks the copy and dependency install.

## Checks

### `tests/hook.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 1 | `hook api: window.__game, canvas, state shape` | 2, 15 |
| 2 | `menu difficulty: arrows clamp without wrapping` | 14 |
| 3 | `start state: Enter resets a fresh game` | 14, 8, 9 |
| 4 | `manual and step: the accumulator is exact` | 4, 15 |

### `tests/physics.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 5 | `fall matches the integrator` | 5, 4 |
| 6 | `terminal speed is sqrt(g / k)` | 5 |

### `tests/shots.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 7 | `drag shortens a clear` | 5, 6, 10, 12 |
| 8 | `clear speed and angle` | 6, 7 |
| 9 | `drop speed and angle` | 6, 7 |
| 10 | `smash speed and angle` | 6, 7 |
| 11 | `smash is faster than a clear` | 6 |
| 12 | `a low smash is played as a clear` | 6 |
| 13 | `reach limit: 1.2 m away cannot hit` | 7 |
| 14 | `swing window: a swing 0.4 s before reach expires` and `... 0.1 s before reach hits` | 7 |

### `tests/rules.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 15 | `movement: speed and clamps` | 8 |
| 16 | `line call: landing exactly on the back line is in` | 10b |
| 17 | `line call: beyond the back line is out` | 10b |
| 18 | `short serve: 1.98 is in, 1.95 is short` | 10b |
| 19 | `net call: crossing below the tape loses the rally` | 10a, 17 |
| 20 | `own-half landing without crossing the net is a net call` | 10b |
| 21 | `rally scoring: server and serve side follow the score` | 11 |
| 22 | `point phase lasts 1.0 s, then the figures reset` | 11 |
| 23 | `game to 11 ends the game` | 11, 14 |
| 24 | `win by 2: 11-10 is not over, 12-10 is` | 11 |
| 25 | `cap at 15: 14-14 is ended by the next point` | 11 |

### `tests/cpu.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 26 | `cpu serve fires 0.6 s into the serve phase` | 9, 17 |
| 27 | `player serve launches at once with Space` | 9, 17 |
| 28 | `cpu returns the player serve on easy` | 12 |
| 29 | `cpu returns the player serve on normal` | 12 |
| 30 | `cpu returns the player serve on hard` | 12 |
| 31 | `cpu does not chase a shot the integrator calls out` | 12, 10 |

### `tests/screens.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 32 | `pause freezes the simulation` | 14, 15 |
| 33 | `same seed and script give the same state` | 13, 15 |

### `tests/audio.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 34 | `sounds: crowd on Enter, hit, thud, smash` | 17 |

### `tests/render.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 35 | `canvas is drawn, not blank` | 16, 2 |
| 36 | `canvas changes during a rally` | 16 |

### `tests/quality.spec.mjs`

| Check | Test | GAME.md |
|---|---|---|
| 37 | `no console errors during 6 s of real-time play` | 2, 14 |
| 38 | `no asset files and no network beyond the page origin` | 2 |
| 39a | `frame cost fits a 60 fps budget` | 4, 15 |
| 39b | `real time keeps pace` | 4 |

### `tests/stretch.spec.mjs` (`--stretch`)

| Test | GAME-stretch.md |
|---|---|
| `stretch mode toggles in the menu` | 1 |
| `stretch doubles keeps partners inside their clamps` | 1 |
| `stretch doubles long service line: 6.2 is out` | 1 |
| `stretch replay: KeyR in the point phase plays the rally back` | 2 |

## Notes on tolerances and helpers

- Expected flights come from `tests/helpers.mjs`, an exact copy of the section 5
  integrator with the section 10 line calls. Positions allow 0.05 m (or 1 %),
  velocities 1 %, shot angles 0.5°, as fixed by the task.
- Shot velocities are read by undoing exactly one integrator tick, because the
  hit is step 3 and the same tick integrates in step 4 (section 18).
- Check 7 clears from the right clamp (`x = -0.2`) so the clear lands past the
  back line: the CPU then predicts "not-in" and never returns it, leaving a
  clean landing call to compare with the integrator.
- The runner answers `/favicon.ico` with 204 so the browser's automatic request
  cannot add a console error; a real favicon file is still caught by check 38.
