// GAME.md section 12 and 13: the CPU's prediction, its shot choice and the RNG
// draws that choice is allowed to make.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseShotDetailed } from "../src/cpu.ts";
import { Game } from "../src/engine.ts";
import { advanceUntil, newGame, tick } from "./support.ts";

function scriptedRng(value: number): { rng: () => number; draws: number[] } {
  const draws: number[] = [];
  return {
    draws,
    rng: () => {
      draws.push(value);
      return value;
    },
  };
}

test("the shot choice draws r1 only when a smash is possible, then always r2", () => {
  const high = scriptedRng(0.5);
  chooseShotDetailed(high.rng, { x: 3.5, y: 2.5 }, "cpu", "normal", "singles");
  assert.equal(high.draws.length, 2, "a contact at or above 2.0 m draws r1 and r2");

  const boundary = scriptedRng(0.5);
  chooseShotDetailed(boundary.rng, { x: 3.5, y: 2.0 }, "cpu", "normal", "singles");
  assert.equal(boundary.draws.length, 2, "2.0 m exactly is high enough for a smash");

  const low = scriptedRng(0.5);
  chooseShotDetailed(low.rng, { x: 3.5, y: 1.99 }, "cpu", "normal", "singles");
  assert.equal(low.draws.length, 1, "a contact below 2.0 m never draws r1");
});

test("r1 below the smash chance puts the smash first", () => {
  const result = chooseShotDetailed(scriptedRng(0.0).rng, { x: 3.5, y: 2.6 }, "cpu", "normal", "singles");
  assert.equal(result.kind, "smash");
});

test("r1 at or above the smash chance leaves it out", () => {
  const result = chooseShotDetailed(scriptedRng(0.99).rng, { x: 3.5, y: 2.6 }, "cpu", "normal", "singles");
  assert.equal(result.kind, "clear");
});

test("r2 below the drop chance orders the remaining shots drop then clear", () => {
  const result = chooseShotDetailed(scriptedRng(0.1).rng, { x: 3.5, y: 2.6 }, "cpu", "easy", "singles");
  assert.equal(result.kind, "drop");
});

test("r2 at or above the drop chance orders them clear then drop", () => {
  const result = chooseShotDetailed(scriptedRng(0.9).rng, { x: 3.5, y: 2.6 }, "cpu", "easy", "singles");
  assert.equal(result.kind, "clear");
});

test("the easy CPU never smashes, whatever r1 is", () => {
  for (const value of [0, 0.1, 0.34]) {
    const result = chooseShotDetailed(scriptedRng(value).rng, { x: 3.5, y: 2.6 }, "cpu", "easy", "singles");
    assert.notEqual(result.kind, "smash");
  }
});

test("a shot that would hit the net is skipped for the next candidate", () => {
  // The mirrored drop from (0.5, 2.9) lands in; the mirror smash goes long.
  const result = chooseShotDetailed(scriptedRng(0.0).rng, { x: 0.5, y: 2.9 }, "cpu", "normal", "singles");
  assert.equal(result.kind, "drop");
});

test("when no candidate is legal the CPU plays a clear", () => {
  const result = chooseShotDetailed(scriptedRng(0.99).rng, { x: 0.2, y: 0.35 }, "cpu", "normal", "singles");
  assert.equal(result.kind, "clear");
  assert.equal(result.draws.length, 1);
});

test("the CPU returns a player's shot at every difficulty", () => {
  for (const difficulty of ["easy", "normal", "hard"] as const) {
    const game = newGame({ difficulty });
    game.keyDown("Space");
    assert.equal(game.state().phase, "rally");
    const ticks = advanceUntil(game, () => game.state().rally >= 2 || game.state().lastCall !== null, 600);
    assert.ok(ticks > 0, `${difficulty} never answered`);
    const state = game.state();
    assert.equal(state.lastHitter, "cpu", `${difficulty} must hit the shuttle back`);
    assert.equal(state.lastCall, null);
    assert.equal(state.rally, 2);
  }
});

test("the CPU does not chase a shot that its prediction calls out", () => {
  for (const difficulty of ["easy", "normal", "hard"] as const) {
    const game = newGame({ difficulty });
    game.launch({ x: -3, y: 1, vx: 28, vy: 12, by: "player" });
    const ticks = advanceUntil(game, () => game.state().lastCall !== null || game.state().screen !== "playing", 600);
    assert.ok(ticks > 0);
    const state = game.state();
    assert.equal(state.lastCall?.call, "out");
    assert.equal(state.cpu.x, 3.5, `${difficulty} must stay home for a shot that will land out`);
    assert.equal(state.rally, 1, "the CPU must never touch a shot it predicted out");
  }
});

test("the CPU does not chase a serve that its prediction calls short", () => {
  const game = newGame({ difficulty: "easy" });
  game.launch({ x: -1.6, y: 1, vx: 5, vy: 6, by: "player", serve: true });
  const ticks = advanceUntil(game, () => game.state().lastCall !== null, 600);
  assert.ok(ticks > 0);
  assert.equal(game.state().lastCall?.call, "short");
  assert.equal(game.state().cpu.x, 3.5);
  assert.equal(game.state().rally, 1);
});

test("the CPU moves toward the predicted intercept and then back home", () => {
  const game = newGame({ difficulty: "hard" });
  game.launch({ x: -3, y: 1, vx: 21, vy: 21, by: "player" });
  // Let the reaction timer run out: the CPU should start moving forward.
  tick(game, 30);
  const chasing = game.state().cpu.x;
  assert.ok(chasing > 3.5, "the CPU leaves its home spot to chase an in shot");
  assert.ok(chasing < 6.7);
  const ticks = advanceUntil(game, () => game.state().lastHitter === "cpu", 400);
  assert.ok(ticks > 0);
  tick(game, 120);
  const after = game.state();
  assert.ok(after.cpu.x < chasing && after.cpu.x >= 3.5, "the CPU walks back toward 3.5 after its hit");
});

test("the same seed gives the same CPU choices", () => {
  const play = (): string[] => {
    const game = new Game();
    game.difficulty = "hard";
    game.startGame();
    game.seed(1234);
    game.keyDown("Space");
    const trace: string[] = [];
    for (let i = 0; i < 600; i++) {
      game.advance(1000 / 120);
      const state = game.state();
      if (state.lastHitter === "cpu") trace.push(`cpu ${state.rally} ${state.shuttle.vx.toFixed(6)}`);
      if (state.lastCall) trace.push(`${state.lastCall.call} ${state.lastCall.x.toFixed(6)}`);
    }
    return trace;
  };
  const first = play();
  const second = play();
  assert.ok(first.length > 0);
  assert.deepEqual(first, second);
});
