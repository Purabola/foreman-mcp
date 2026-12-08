# Shuttle — game spec

This is the complete spec. Build it exactly. Every number in this file is required.

## 1. Overview

"Shuttle" is a one-player badminton game in a browser. The player plays against a CPU opponent. The view is a side view of a singles court. Scoring is rally scoring to 11.

The build has three parts of similar size:

1. **Engine** — pure TypeScript, no DOM. Fixed-timestep physics, the seeded RNG, hits, line calls, service, score, phase flow. It runs without a browser.
2. **Art and render** — canvas drawing. Court, net, figures, shuttle, trail, crowd, score board, and the menu, pause and game-over screens.
3. **Play layer** — keyboard input, the CPU opponent, synthesised WebAudio sound, screen flow.

Everything is drawn and synthesised in code. There are no asset files.

## 2. Hard constraints

- The page has a `<canvas id="court" width="960" height="540">`, present from page load. The menu screen uses it too.
- No image, audio, video or font files in the build. No web fonts; use a system font stack.
- No network requests except loading the page's own built files.
- No runtime libraries. Keep it plain TypeScript and browser APIs.
- The starter repo already builds with Vite: `index.html` loads `/src/main.ts`. Keep that entry point.
- `npm test` must pass (see section 19).

## 3. World

| | value |
|---|---|
| x axis | horizontal, in metres |
| y axis | height, in metres, `y = 0` is the floor |
| net | at `x = 0`, height `1.524` m |
| player's half | `x` in `[-6.7, 0)` |
| CPU's half | `x` in `(0, 6.7]` |
| back lines | `x = -6.7` and `x = 6.7` |
| short service lines | `x = -1.98` and `x = 1.98` |

Lines are IN: a landing point exactly on 6.7 or 1.98 is in (see the tolerance in section 10).

## 4. Time

| | value |
|---|---|
| timestep `dt` | `1/120` s |
| ticks per second | 120 |

The simulation advances only in whole ticks. Keep an integer accumulator `acc` in units of `ms * 120` and advance by `ms` milliseconds like this:

```ts
acc += ms * 120;
const ticks = Math.floor(acc / 1000);
acc -= ticks * 1000;
for (let i = 0; i < ticks; i++) tick();
```

So 1000 ms is exactly 120 ticks. Float drift does not accumulate.

While a game runs, `state().time` is the number of ticks run since that game started, divided by 120. It is 0 in the menu.

The real-time loop uses `requestAnimationFrame` with the same accumulator. Clamp each frame's elapsed time to 250 ms before adding it. `manual(true)` stops that loop from advancing the simulation; `step(ms)` uses the same accumulator.

All timers count ticks:

| seconds | ticks |
|---|---|
| 0.15 | 18 |
| 0.25 | 30 |
| 0.30 | 36 |
| 0.50 | 60 |
| 0.60 | 72 |
| 1.00 | 120 |

## 5. Shuttle physics

Run this once per tick, with `g = 9.81` and `k = 0.21` per metre. The acceleration uses the velocity at the start of the tick (semi-implicit Euler):

```ts
const s = Math.sqrt(vx * vx + vy * vy);
vx += (-k * s * vx) * dt;
vy += (-g - k * s * vy) * dt;
x += vx * dt;
y += vy * dt;
```

The terminal speed is `sqrt(g / k) = 6.83` m/s.

## 6. Shots

Every shot launches from the shuttle's current position at the moment of contact. Angles are measured from the horizontal, toward the opponent, positive upward. The player's shots have `vx > 0`. The CPU uses the same table mirrored: `vx < 0`, same `vy`.

| shot | speed (m/s) | angle (deg) | launch `vx` | launch `vy` | player input |
|---|---|---|---|---|---|
| serve | 26 | 45 | `+18.38` | `+18.38` | Space |
| clear | 30 | 45 | `+21.21` | `+21.21` | KeyZ |
| drop | 9 | 25 | `+8.16` | `+3.80` | KeyX |
| smash | 30 | -6 | `+29.84` | `-3.14` | KeyC |

Space launches the serve at once (section 9). KeyZ, KeyX and KeyC arm a swing of that type (section 7); the shot fires when the swing connects.

A smash needs a contact height `y >= 2.0`. If KeyC is pressed and the contact is below 2.0, the shot is a clear instead.

Example landings, computed with exactly the integrator in section 5, `dt = 1/120`, linear interpolation to `y = 0` (section 10b). The net-height column is the interpolated height where the path crosses `x = 0` (section 10a).

| shot | from `(x, y)` | launch `(vx, vy)` | net height (m) | landing `x` |
|---|---|---|---|---|
| clear | `(-5, 2.9)` | `(21.21, 21.21)` | 6.88 | **4.17** |
| clear | `(-3, 1.0)` | `(21.21, 21.21)` | 3.78 | **5.89** |
| drop | `(-3, 2.0)` | `(8.16, 3.80)` | 2.27 | **1.83** |
| smash | `(-3, 2.9)` | `(29.84, -3.14)` | 2.49 | **5.21** |
| serve | `(-3.2, 1.0)` | `(18.38, 18.38)` | 3.86 | **5.16** |

## 7. Reach and hitting

A side can hit only when all of these hold:

- the shuttle is in play,
- the shuttle is on that side's half (player: `x < 0`; CPU: `x > 0`),
- that side was not the last hitter (no double hit),
- `|shuttle.x - side.x| <= 0.8`,
- `0.3 <= shuttle.y <= 2.9`.

Player swings. Pressing KeyZ (clear), KeyX (drop) or KeyC (smash) arms a swing of that type for 0.25 s (30 ticks). A new press replaces the armed swing. On every tick while a swing is armed, if the player can hit, the hit happens at once and the swing is used up. Presses in the serve phase do nothing.

CPU swings automatically on the first tick it can hit, with no arming. Its hit check is skipped until it has decided to chase (section 12), and it never hits a shuttle its prediction calls not-in.

## 8. Movement

| | value |
|---|---|
| player speed | 5.0 m/s while ArrowLeft or ArrowRight is held |
| both arrows held | no movement |
| player clamp | `[-6.7, -0.2]` |
| CPU clamp | `[0.2, 6.7]` |
| serve-phase reset | player `x = -3.5`, CPU `x = 3.5` |

Movement runs in the serve phase and the rally phase only. Figures have no `y`; they stand on the floor. The CPU's movement speed comes from its difficulty (section 12).

At the start of every serve phase the player is placed at `x = -3.5` and the CPU at `x = 3.5`.

## 9. Serving

In the serve phase the shuttle is held and not in play:

| | value |
|---|---|
| `x` | `server.x + 0.3 * dir`, with `dir = +1` for the player and `-1` for the CPU |
| `y` | `1.0` |
| `vx`, `vy` | `0`, `0` |
| follows the server | yes, every tick, while the server moves |

The player serves by pressing Space, in the serve phase and only when the player is the server. The shuttle launches at once as a serve.

The CPU serves automatically 0.6 s (72 ticks) after the serve phase starts. The serve fires in the timers step of tick 72.

A launched serve sets `phase = "rally"`, `rally = 1` and `lastHitter` to the server.

## 10. Line calls

Check after the shuttle moves in each tick, in this order. Use a tolerance of `1e-9` for the line comparisons, so `x = 6.7` and `x = 1.98` count as on the line.

**a. Net.** If the shuttle crossed `x = 0` during this tick (the sign of `x` changed), interpolate linearly between the tick's start and end positions to get `y` at the crossing. If that `y <= 1.524`, the call is `"net"`, reported at `x = 0`. The last hitter loses the rally.

**b. Floor.** If `y <= 0`, interpolate linearly to `y = 0` between the tick's start and end positions. That `x` is the landing point. Then:

| condition | call | winner |
|---|---|---|
| the landing is on the last hitter's own half | `"net"` | the receiver: last hitter loses |
| `|x| > 6.7` | `"out"` | the receiver: last hitter loses |
| the shot is a serve and `|x| < 1.98` | `"short"` | the receiver: server loses |
| otherwise | `"in"` | the side whose half it landed in loses |

A landing on the CPU half (`0 < x <= 6.7`) is `in`: the player wins the rally. A landing on the player half (`-6.7 <= x < 0`) is `in`: the CPU wins.

A shot counts as a serve while it is the serve's own flight, that is until the receiver hits. `launch(..., { serve: true })` also counts (section 15).

At the call the shuttle stops and stays where the call put it: at `x = 0` and the crossing height for a net call, at the landing point with `y = 0` for the others. `inPlay` becomes `false`.

## 11. Scoring and flow

- Rally scoring: every rally gives one point to its winner.
- Game to 11, win by 2, capped at 15. At 14-14 the next point wins 15-14.
- The winner of a rally serves the next rally.
- `serveSide` is `"right"` when the server's score is even, else `"left"`. At 0-0 the server serves from the right.
- The player serves the first rally of each game.

After a call the game enters the `"point"` phase for exactly 1.0 s (120 ticks). The shuttle is not in play, it lies where it landed, and nothing moves. Then a new serve phase starts: positions reset to `-3.5` and `3.5`, `rally = 0`, and `server` and `serveSide` are updated.

If the point ends the game, the screen becomes `"over"` at once instead, with `winner` set. The phase stays `"rally"`.

## 12. CPU opponent

| difficulty | move speed | reaction delay | smash chance | drop chance |
|---|---|---|---|---|
| easy | 3.0 m/s | 0.50 s (60 ticks) | 0.00 | 0.20 |
| normal | 4.0 m/s | 0.30 s (36 ticks) | 0.35 | 0.35 |
| hard | 5.0 m/s | 0.15 s (18 ticks) | 0.60 | 0.45 |

The default difficulty is normal.

**Reacting.** When the player hits, or serves, or calls `launch` with `by: "player"`, the CPU starts its reaction timer. Until the timer runs out the CPU keeps doing what it was doing.

**Predicting.** When the timer runs out, the CPU predicts once for that flight. It runs the section 5 integrator forward from the shuttle's current state and applies the section 10 calls to that path. If the result is not `"in"` with the landing on the CPU half, the CPU does not chase and never hits that shuttle. Otherwise its target `x` is where the predicted path first descends through `y = 1.5` on the CPU half (`x > 0`, `vy < 0`), clamped to `[0.2, 6.7]`. If the path never descends through `y = 1.5` on the CPU half (for example a launch that starts below 1.5 there), the target `x` is the predicted landing `x`, clamped to `[0.2, 6.7]`. The CPU moves toward the target at its speed, stopping on it and never overshooting.

**Returning.** After the CPU hits, it moves back toward `x = 3.5` at its speed, stopping on it and never overshooting.

**Choosing the shot.** Do this when it hits, at the contact point:

1. If the contact `y >= 2.0`, draw `r1 = rng()`. If `r1 < smash chance`, the first candidate is a smash. If the contact is below 2.0, do not draw `r1` and there is no smash candidate.
2. Always draw `r2 = rng()`. Order the remaining two shots as `[drop, clear]` if `r2 < drop chance`, else `[clear, drop]`.
3. Play the first candidate whose simulated flight, from the contact point with that shot's mirrored velocity, gets no `"net"` call and lands `in` on the player half (`-6.7 <= x < 0`). If no candidate qualifies, play a clear.

## 13. RNG

This is the only RNG the game state depends on: mulberry32, 32-bit, returning `[0, 1)`. The default seed is 1. `seed(n)` resets it.

```ts
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
```

The RNG is used only by the CPU shot choice. Visuals may use `Math.random` freely, but must not change `state()`.

## 14. Screens and keys

`screen` is one of `"menu"`, `"playing"`, `"paused"`, `"over"`.

**Menu.** Shows the difficulty list easy, normal, hard from top to bottom, with normal selected at load. ArrowUp moves one step toward easy, ArrowDown toward hard, clamped with no wrap. Enter starts a game: `screen = "playing"`, score 0-0, player serves from the right, simulated time reset to 0, serve phase, player at `-3.5`, CPU at `3.5`.

**Playing.** Escape pauses: `screen = "paused"`, nothing advances, `step()` does nothing.

**Paused.** Escape resumes.

**Over.** Enter returns to the menu; the difficulty is kept.

Keys act on press (`keydown`, ignoring auto-repeat), immediately when pressed. Movement keys act while held. Listen on `window` for `keydown` and `keyup` and use `KeyboardEvent.code`.

## 15. Test hook

`window.__game` must exist as soon as the page script has run, with exactly these methods:

| method | behaviour |
|---|---|
| `seed(n: number): void` | reset the RNG to seed `n` |
| `manual(on: boolean): void` | `true`: the real-time loop stops advancing the simulation, it may keep drawing; `false`: real time again |
| `step(ms: number): void` | advance by `ms` with the section 4 accumulator, then draw one frame. Works in manual and real-time mode. Changes nothing unless `screen === "playing"` |
| `press(code: string): void` | exactly a `keydown` of that `KeyboardEvent.code`, including the audio unlock of section 17 |
| `release(code: string): void` | exactly a `keyup` of that code |
| `launch(opts): void` | test helper, see below |
| `state(): object` | a fresh plain JSON-serialisable snapshot, see below |

`launch(opts: { x: number, y: number, vx: number, vy: number, by: "player" | "cpu", serve?: boolean }): void` works only when `screen === "playing"` and `phase` is `"serve"` or `"rally"`; otherwise it is ignored. It puts the shuttle in play at that state, sets `lastHitter = by`, `phase = "rally"`, `rally += 1`. `serve` (default `false`) makes the flight count as a serve for the short-serve rule, with `by` as the server. The launch itself plays no sound; the call that ends the flight plays the usual sound. When `by` is `"player"` it starts the CPU reaction timer.

`state()` returns exactly this shape:

```ts
{
  screen: "menu" | "playing" | "paused" | "over",
  difficulty: "easy" | "normal" | "hard",
  phase: "serve" | "rally" | "point",
  time: number,            // simulated seconds since the game started; 0 in the menu
  score: { player: number, cpu: number },
  server: "player" | "cpu",
  serveSide: "right" | "left",
  rally: number,           // hits in the current rally, serve included; 0 in the serve phase
  shuttle: { x: number, y: number, vx: number, vy: number, inPlay: boolean },
  player: { x: number },
  cpu: { x: number },
  lastHitter: "player" | "cpu" | null,
  lastCall: { call: "in" | "out" | "net" | "short", x: number, winner: "player" | "cpu" } | null,
  winner: "player" | "cpu" | null,
  audio: { created: number, lastSound: "hit" | "smash" | "thud" | "net" | "crowd" | null }
}
```

In the menu, `phase` is `"serve"` and everything else holds the defaults of a new game: difficulty as selected, `time` 0, score 0-0, `server` `"player"`, `serveSide` `"right"`, `rally` 0, the held shuttle, `player.x` `-3.5`, `cpu.x` `3.5`, `lastHitter` null, `lastCall` null, `winner` null. `audio.created` keeps counting, and `audio.lastSound` keeps its last value.

`lastHitter` is `null` while the shuttle is not in play and is set to the side that launches a shot as the shot launches. The point phase keeps the last hitter; the next serve phase clears it. `lastCall` keeps its value until the next call replaces it, and `winner` is `null` until a point ends the game. Both reset for a new game.

## 16. Art

Draw everything on the canvas, in code:

- the court floor and every line from section 3, all visible,
- the net and its posts at true height,
- both figures, each with a racket that visibly swings,
- the shuttle as a cone pointing along its velocity, cork first,
- a trail of the shuttle's recent positions,
- a short flash at each contact point,
- a score board with both scores, who serves, the serve side and the difficulty,
- a simple crowd that reacts when a point ends.

The menu, pause and game-over screens are drawn on the canvas too. An HTML overlay is allowed in addition, but the canvas must stay visible.

Suggested mapping, not required: 64 px per metre, `x = 0` at the canvas centre (480 px), the floor at `y = 450` px.

## 17. Sound

Use WebAudio, all sounds synthesised. The named sounds are:

| name | when |
|---|---|
| `hit` | a serve, a clear, a drop |
| `smash` | a smash |
| `thud` | the shuttle hits the floor, on `in`, `out` and `short` calls |
| `net` | a net call |
| `crowd` | game start on Enter, and game over |

Create the `AudioContext` lazily on the first key press, real or through `press()`.

Every time a sound plays: set `lastSound` to its name, and count every `AudioNode` the game creates in `audio.created` (oscillators, gains, filters, buffer sources, ...). Both must happen even when the `AudioContext` is suspended, as headless browsers keep it. If no `AudioContext` exists at all, still set `lastSound`.

## 18. Tick order

Every tick runs these steps in this order:

1. player movement from the held keys,
2. CPU movement,
3. hit checks: the player's armed swing, then the CPU,
4. shuttle integration (section 5),
5. line calls (section 10),
6. timers: swing, point phase, CPU serve delay, CPU reaction.

Which steps run depends on the phase:

| phase | steps that run |
|---|---|
| `"serve"` | 1 (the held shuttle then follows the server), 6. Steps 3 to 5 do nothing: the shuttle is not in play |
| `"rally"` | all six |
| `"point"` | 6 only. The shuttle stays still and nothing else changes |

## 19. Done

`npm test` passes. `window.__game` behaves as section 15 says. Every number in this file is used as given.
