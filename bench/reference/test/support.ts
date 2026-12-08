// Shared helpers for the engine tests. Not a test file itself.

import { Game } from "../src/engine.ts";
import type { Difficulty, Mode } from "../src/physics.ts";

export const TICK_MS = 1000 / 120;

export interface NewGameOptions {
  difficulty?: Difficulty;
  mode?: Mode;
}

export function newGame(opts: NewGameOptions = {}): Game {
  const game = new Game();
  if (opts.difficulty) game.difficulty = opts.difficulty;
  if (opts.mode) game.mode = opts.mode;
  game.startGame();
  return game;
}

export function tick(game: Game, count = 1): void {
  for (let i = 0; i < count; i++) game.advance(TICK_MS);
}

// Advances one tick at a time until the predicate holds. Returns the number of
// ticks run, or -1 when the deadline ran out.
export function advanceUntil(game: Game, predicate: () => boolean, maxTicks = 3000): number {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return i;
    game.advance(TICK_MS);
  }
  return predicate() ? maxTicks : -1;
}

// A short, steep shot from just behind the net: it lands in on the CPU half in
// about a quarter of a second, so the CPU never gets its reaction timer.
export function winPointForPlayer(game: Game): void {
  game.launch({ x: -0.3, y: 2.9, vx: 8, vy: -12, by: "player" });
  const result = advanceUntil(game, () => game.state().phase !== "rally" || game.state().screen !== "playing");
  if (result < 0) throw new Error("the shot never ended the rally");
}

export function winPointForCpu(game: Game): void {
  game.launch({ x: 0.3, y: 2.9, vx: -8, vy: -12, by: "cpu" });
  const result = advanceUntil(game, () => game.state().phase !== "rally" || game.state().screen !== "playing");
  if (result < 0) throw new Error("the shot never ended the rally");
}

// Runs out the point phase and leaves the game in the next serve phase.
export function settleToServePhase(game: Game): void {
  const result = advanceUntil(game, () => game.state().phase === "serve" || game.state().screen === "over");
  if (result < 0) throw new Error("the game never reached the next serve phase");
}
