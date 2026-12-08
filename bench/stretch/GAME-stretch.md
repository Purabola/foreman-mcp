# Shuttle — stretch additions

This file adds to `GAME.md`. Everything in `GAME.md` still holds unless this file changes it. Every number here is required.

State changes. `state()` gains these fields, in both modes:

```ts
{
  mode: "singles" | "doubles",
  partner: { x: number },       // the player's partner
  cpuPartner: { x: number },    // the CPU's partner
  replay: { active: boolean, frame: number, frames: number }
}
```

## 1. Mode

**Menu.** ArrowLeft and ArrowRight toggle the mode. Both keys switch between singles and doubles. The default is singles. The menu draws the current mode. The chosen mode survives a return from the game-over screen.

**Singles.** `partner.x` is `-1.5` and `cpuPartner.x` is `1.5`. They do not move, cannot hit and are not drawn.

**Doubles.** Each side gets a second figure on the court.

| figure | clamp | home | notes |
|---|---|---|---|
| player | `[-6.7, -0.2]` | `-3.5` | moves from the held arrow keys, as before |
| player's partner | `[-3.35, -0.2]` | `-1.5` | CPU-controlled at the chosen difficulty, covers the front |
| CPU | `[0.2, 6.7]` | `3.5` | as before |
| CPU's partner | `[0.2, 3.35]` | `1.5` | CPU-controlled at the chosen difficulty, covers the front |

At the start of every serve phase the figures reset to their homes.

**Reach and the last-hitter rule.** Every figure uses the reach rule of GAME.md section 7 against the shuttle. A side's two figures count as one side for the last-hitter rule: after the player's side hits, neither player figure can hit until the CPU's side hits again, and the reverse.

**The partners' AI.** A partner runs the same react, predict, move and return cycle as the main CPU, at the same difficulty, against its own clamp and home:

- when the other side hits or serves, it starts its reaction timer,
- its prediction is `in` on its own side's half, and it does not chase a flight that is not,
- its target is where the predicted path first descends through `y = 1.5`, clamped to its own range,
- after it hits, it returns to its home.

**Who hits.** The main figure of a side is checked before its partner, in the same hit step.

- The player's side hits only from an armed swing, as before. The armed swing covers both player figures: the player hits if it can, else the partner hits if it can. The swing then counts as used.
- The CPU's side hits automatically on the first tick it can, as before. The CPU hits if it can, else its partner hits if it can, using the shot the CPU side chose for that contact.
- A partner uses the main CPU's shot choice (GAME.md section 12), with its side's aim: the player's partner aims at the CPU half, the CPU's partner aims at the player half.

**Serving in doubles.** The serve is taken by the main figure of the serving side, at `server.x + 0.3 * dir` as before. A partner never serves.

**Doubles long service line.** In doubles a serve that lands on the receiver's half with `|x| > 5.94` is called `"out"`. A landing exactly on `5.94` is in (tolerance `1e-9`). Draw the two doubles long service lines at `x = -5.94` and `x = 5.94` while in doubles. The singles short service lines at `±1.98` stay.

The call order of GAME.md section 10b is kept, with the doubles check after the `|x| > 6.7` check:

1. landing on the last hitter's own half: `"net"`,
2. `|x| > 6.7`: `"out"`,
3. doubles serve and `|x| > 5.94` on the receiver's half: `"out"`,
4. serve and `|x| < 1.98`: `"short"`,
5. otherwise: `"in"`.

**Tick order in doubles.** The six steps of GAME.md section 18 keep their order:

1. the player's main figure moves from the held keys,
2. the CPU, the CPU's partner and the player's partner move,
3. hit checks: the player's side (main figure first, then the partner), then the CPU's side (main figure first, then the partner),
4. to 6. as before.

In singles the courts hold only the player and the CPU, and section 18 is unchanged.

## 2. Replay

**Recording.** The game records one frame at the end of each tick while `phase === "rally"`. A frame stores the shuttle position and the `x` of every figure on the court. The buffer clears when a shot launches a rally (`phase` becomes `"rally"`) and keeps the last rally after it ends, so it is available in the point phase and on the over screen. `replay.frames` is the number of recorded frames.

**Playing it back.** KeyR starts the replay when `screen === "playing"` and `phase === "point"`, or when `screen === "over"`. It does nothing otherwise, and nothing while a replay is active.

The replay plays at half speed: one recorded frame every 2 ticks. `replay.active` is `true`, `replay.frame` starts at 0 and counts up one per frame shown, and the canvas draws the recorded frames in place of the live game.

`step(ms)` advances the replay while it is active. Nothing else changes during a replay: no timer runs, `state().time` holds still, and the shuttle and figures do not move. When `replay.frame` reaches `replay.frames` the replay ends on its own: `replay.active` becomes `false` and the game is back where it was, the point phase or the over screen, unchanged.

Escape ends a replay early, with the same result. If `replay.frames` is 0, KeyR does nothing.
