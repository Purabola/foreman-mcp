// GAME.md section 4: the simulation advances only in whole ticks, and the
// integer accumulator gives exactly 120 ticks per 1000 ms with no drift.

import { test } from "node:test";
import assert from "node:assert/strict";
import { newGame, tick } from "./support.ts";

test("1000 ms is exactly 120 ticks", () => {
  const game = newGame();
  game.advance(1000);
  assert.equal(game.state().time, 1);
  assert.equal(game.state().time * 120, 120);
});

test("the tick count does not drift over many small steps", () => {
  const game = newGame();
  for (let i = 0; i < 1000; i++) game.advance(1);
  assert.equal(game.state().time, 1);

  for (let i = 0; i < 10; i++) game.advance(100);
  assert.equal(game.state().time, 2);

  game.advance(999);
  assert.equal(game.state().time, 2 + 119 / 120);
  game.advance(1);
  assert.equal(game.state().time, 3);
});

test("a partial tick is kept until it adds up", () => {
  const game = newGame();
  game.advance(4);
  assert.equal(game.state().time, 0);
  game.advance(4); // 8 ms, still under one tick
  assert.equal(game.state().time, 0);
  game.advance(1); // 9 ms = 1.08 ticks
  assert.equal(game.state().time, 1 / 120);
});

test("time stays 0 in the menu", () => {
  const game = newGame();
  game.screen = "menu";
  game.advance(5000);
  assert.equal(game.state().time, 0);
});

test("nothing advances while paused", () => {
  const game = newGame();
  game.keyDown("Escape");
  assert.equal(game.state().screen, "paused");
  game.advance(1000);
  assert.equal(game.state().time, 0);
  assert.equal(game.state().phase, "serve");
});

test("a single tick moves the player by speed * dt", () => {
  const game = newGame();
  game.keyDown("ArrowLeft");
  tick(game, 1);
  assert.ok(Math.abs(game.state().player.x - (-3.5 - 5 / 120)) < 1e-12);
  game.keyUp("ArrowLeft");
});
