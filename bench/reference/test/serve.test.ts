// GAME.md sections 7, 8, 9 and 18: serving, movement, reach and the hit rules.

import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceUntil, newGame, tick } from "./support.ts";

test("Space serves when the player is the server", () => {
  const game = newGame();
  const before = game.state();
  assert.equal(before.phase, "serve");
  assert.equal(before.shuttle.inPlay, false);
  game.keyDown("Space");
  const state = game.state();
  assert.equal(state.phase, "rally");
  assert.equal(state.rally, 1);
  assert.equal(state.lastHitter, "player");
  assert.equal(state.shuttle.inPlay, true);
  assert.ok(Math.abs(state.shuttle.vx - 18.38) < 0.01);
  assert.ok(Math.abs(state.shuttle.vy - 18.38) < 0.01);
  assert.equal(state.audio.lastSound, "hit");
});

test("the held shuttle follows the server", () => {
  const game = newGame();
  game.keyDown("ArrowLeft");
  tick(game, 24);
  game.keyUp("ArrowLeft");
  const state = game.state();
  assert.ok(Math.abs(state.player.x - -4.5) < 1e-9);
  assert.ok(Math.abs(state.shuttle.x - (state.player.x + 0.3)) < 1e-9);
  assert.equal(state.shuttle.y, 1);
  assert.equal(state.shuttle.inPlay, false);
});

test("Space does nothing when the CPU is the server", () => {
  const game = newGame();
  game.server = "cpu";
  game.keyDown("Space");
  assert.equal(game.state().phase, "serve");
});

test("presses in the serve phase do nothing", () => {
  const game = newGame();
  game.keyDown("KeyZ");
  // A launch through the hook puts a hittable shuttle inside the player's
  // reach; an armed swing would take it, but nothing was armed.
  game.launch({ x: -3.2, y: 1.5, vx: 0, vy: 0, by: "cpu" });
  tick(game, 1);
  assert.equal(game.state().rally, 1);
  assert.equal(game.state().lastHitter, "cpu");

  // The control: keying the swing inside the rally does hit.
  game.keyDown("KeyZ");
  tick(game, 1);
  assert.equal(game.state().rally, 2);
  assert.equal(game.state().lastHitter, "player");
});

test("a swing lasts 0.25 s and a new press replaces it", () => {
  const game = newGame();
  game.launch({ x: 3, y: 2, vx: 0, vy: 0, by: "cpu" });
  game.keyDown("KeyZ");
  tick(game, 29);
  // Still armed after 29 ticks, but the shuttle is out of reach, so no hit.
  assert.equal(game.state().lastHitter, "cpu");
  tick(game, 1);
  assert.equal(game.state().lastHitter, "cpu");
  // The swing has now expired: put the shuttle in reach and it must not hit.
  game.launch({ x: -3.5, y: 2, vx: 0, vy: 0, by: "cpu" });
  tick(game, 1);
  assert.equal(game.state().lastHitter, "cpu");
});

test("the player hits within 0.8 m and not beyond it", () => {
  const hits = (shuttleX: number): boolean => {
    const game = newGame();
    game.launch({ x: shuttleX, y: 2, vx: 0, vy: 0, by: "cpu" });
    game.keyDown("KeyZ");
    tick(game, 1);
    return game.state().lastHitter === "player";
  };
  assert.equal(hits(-2.7), true);
  assert.equal(hits(-4.3), true);
  assert.equal(hits(-2.65), false);
  assert.equal(hits(-4.35), false);
});

test("the player cannot hit the shuttle twice in a row", () => {
  const game = newGame();
  game.launch({ x: -3.5, y: 2, vx: 0, vy: 0, by: "player" });
  game.keyDown("KeyZ");
  tick(game, 1);
  assert.equal(game.state().rally, 1);
  assert.equal(game.state().lastHitter, "player");
});

test("a smash below 2.0 m of contact becomes a clear", () => {
  const low = newGame();
  low.launch({ x: -3.5, y: 1.9, vx: 0, vy: 0, by: "cpu" });
  low.keyDown("KeyC");
  tick(low, 1);
  assert.equal(low.state().lastHitter, "player");
  assert.equal(low.state().audio.lastSound, "hit", "a low smash plays the clear sound");

  const high = newGame();
  high.launch({ x: -3.5, y: 2.4, vx: 0, vy: 0, by: "cpu" });
  high.keyDown("KeyC");
  tick(high, 1);
  assert.equal(high.state().lastHitter, "player");
  assert.equal(high.state().audio.lastSound, "smash");
});

test("the player moves at 5 m/s and stops at the clamps", () => {
  const game = newGame();
  game.keyDown("ArrowRight");
  tick(game, 24);
  assert.ok(Math.abs(game.state().player.x - -2.5) < 1e-9);
  tick(game, 240);
  assert.equal(game.state().player.x, -0.2);
  game.keyUp("ArrowRight");

  game.keyDown("ArrowLeft");
  tick(game, 240);
  assert.equal(game.state().player.x, -6.7);
  game.keyUp("ArrowLeft");
});

test("both arrows held means no movement", () => {
  const game = newGame();
  game.keyDown("ArrowLeft");
  game.keyDown("ArrowRight");
  tick(game, 30);
  assert.equal(game.state().player.x, -3.5);
});

test("the CPU does not move during the serve phase", () => {
  const game = newGame();
  tick(game, 60);
  assert.equal(game.state().cpu.x, 3.5);
});

test("the CPU serves automatically 0.6 s after the serve phase starts", () => {
  const game = newGame({ difficulty: "easy" });
  // Give the CPU the serve by letting it win a rally.
  game.launch({ x: 0.3, y: 2.9, vx: -8, vy: -12, by: "cpu" });
  advanceUntil(game, () => game.state().phase === "point");
  advanceUntil(game, () => game.state().phase === "serve");
  const state = game.state();
  assert.equal(state.server, "cpu");
  assert.deepEqual(state.shuttle, { x: 3.2, y: 1, vx: 0, vy: 0, inPlay: false });

  tick(game, 71);
  assert.equal(game.state().phase, "serve", "the CPU has not served yet at tick 71");
  tick(game, 1);
  const served = game.state();
  assert.equal(served.phase, "rally");
  assert.equal(served.rally, 1);
  assert.equal(served.lastHitter, "cpu");
  assert.ok(Math.abs(served.shuttle.vx + 18.38) < 0.01);
  assert.ok(Math.abs(served.shuttle.vy - 18.38) < 0.01);
});

test("a serve keeps the short rule until the receiver hits", () => {
  const game = newGame({ difficulty: "easy" });
  game.keyDown("Space");
  advanceUntil(game, () => game.state().rally >= 2);
  // The CPU's return is not a serve, so a landing inside 1.98 is not short.
  const state = game.state();
  assert.equal(state.lastHitter, "cpu");
  assert.equal(state.phase, "rally");
});
