// GAME.md section 11: rally scoring, serve sides, game to 11 win by 2 capped at
// 15, and the exact 1.0 s point phase.

import { test } from "node:test";
import assert from "node:assert/strict";
import { gameWinner, serveSideFor } from "../src/engine.ts";
import { advanceUntil, newGame, settleToServePhase, tick, winPointForCpu, winPointForPlayer } from "./support.ts";

test("the serve side is right when the server's score is even", () => {
  assert.equal(serveSideFor(0), "right");
  assert.equal(serveSideFor(1), "left");
  assert.equal(serveSideFor(2), "right");
  assert.equal(serveSideFor(11), "left");
});

test("the game is to 11, win by 2, capped at 15", () => {
  assert.equal(gameWinner({ player: 11, cpu: 9 }), "player");
  assert.equal(gameWinner({ player: 10, cpu: 9 }), null);
  assert.equal(gameWinner({ player: 11, cpu: 10 }), null);
  assert.equal(gameWinner({ player: 12, cpu: 10 }), "player");
  assert.equal(gameWinner({ player: 14, cpu: 14 }), null);
  assert.equal(gameWinner({ player: 15, cpu: 14 }), "player");
  assert.equal(gameWinner({ player: 15, cpu: 0 }), "player");
  assert.equal(gameWinner({ player: 9, cpu: 11 }), "cpu");
  assert.equal(gameWinner({ player: 10, cpu: 12 }), "cpu");
  assert.equal(gameWinner({ player: 14, cpu: 15 }), "cpu");
});

test("a new game starts 0-0 with the player serving from the right", () => {
  const game = newGame();
  const state = game.state();
  assert.equal(state.screen, "playing");
  assert.equal(state.phase, "serve");
  assert.equal(state.time, 0);
  assert.deepEqual(state.score, { player: 0, cpu: 0 });
  assert.equal(state.server, "player");
  assert.equal(state.serveSide, "right");
  assert.equal(state.rally, 0);
  assert.equal(state.player.x, -3.5);
  assert.equal(state.cpu.x, 3.5);
  assert.deepEqual(state.shuttle, { x: -3.2, y: 1, vx: 0, vy: 0, inPlay: false });
  assert.equal(state.lastHitter, null);
  assert.equal(state.lastCall, null);
  assert.equal(state.winner, null);
});

test("one rally is worth one point and the winner serves next", () => {
  const game = newGame({ difficulty: "easy" });
  winPointForPlayer(game);
  let state = game.state();
  assert.equal(state.phase, "point");
  assert.equal(state.score.player, 1);
  assert.deepEqual(state.lastCall?.call, "in");
  assert.equal(state.lastCall?.winner, "player");

  settleToServePhase(game);
  state = game.state();
  assert.equal(state.phase, "serve");
  assert.equal(state.server, "player");
  assert.equal(state.serveSide, "left", "1 is odd, so the server serves from the left");
  assert.equal(state.player.x, -3.5);
  assert.equal(state.cpu.x, 3.5);
  assert.equal(state.rally, 0);
  assert.equal(state.lastHitter, null);
});

test("the CPU winning a rally makes it the server", () => {
  const game = newGame({ difficulty: "easy" });
  winPointForCpu(game);
  assert.equal(game.state().score.cpu, 1);
  settleToServePhase(game);
  const state = game.state();
  assert.equal(state.server, "cpu");
  assert.equal(state.serveSide, "left");
  assert.equal(state.shuttle.x, 3.5 - 0.3);
});

test("the point phase lasts exactly 120 ticks", () => {
  const game = newGame({ difficulty: "easy" });
  winPointForPlayer(game);
  assert.equal(game.state().phase, "point");
  tick(game, 119);
  assert.equal(game.state().phase, "point", "still in the point phase after 119 ticks");
  tick(game, 1);
  assert.equal(game.state().phase, "serve", "the serve phase starts on the 120th tick");
});

test("nothing moves during the point phase", () => {
  const game = newGame({ difficulty: "easy" });
  winPointForPlayer(game);
  const before = game.state();
  game.keyDown("ArrowLeft");
  game.advance(500);
  game.keyUp("ArrowLeft");
  const after = game.state();
  assert.equal(after.phase, "point");
  assert.equal(after.player.x, before.player.x);
  assert.equal(after.shuttle.x, before.shuttle.x);
  assert.equal(after.shuttle.y, before.shuttle.y);
  assert.equal(after.time, before.time + 60 / 120);
});

test("the game ends at 11 with a two point lead", () => {
  const game = newGame({ difficulty: "easy" });
  for (let i = 0; i < 10; i++) {
    winPointForPlayer(game);
    settleToServePhase(game);
  }
  assert.deepEqual(game.state().score, { player: 10, cpu: 0 });
  assert.equal(game.state().screen, "playing", "10-0 is not a win");

  winPointForPlayer(game);
  const state = game.state();
  assert.equal(state.screen, "over");
  assert.equal(state.winner, "player");
  assert.equal(state.phase, "rally", "the phase stays rally when the game ends");
  assert.equal(state.score.player, 11);
  assert.equal(state.shuttle.inPlay, false);

  const frozen = state.time;
  game.advance(1000);
  assert.equal(game.state().time, frozen, "the over screen does not advance");
});

test("11-10 is not a win, 12-10 is", () => {
  const game = newGame({ difficulty: "easy" });
  for (let i = 0; i < 10; i++) {
    winPointForPlayer(game);
    settleToServePhase(game);
    winPointForCpu(game);
    settleToServePhase(game);
  }
  assert.deepEqual(game.state().score, { player: 10, cpu: 10 });

  winPointForPlayer(game);
  assert.deepEqual(game.state().score, { player: 11, cpu: 10 });
  assert.equal(game.state().screen, "playing", "11-10 needs a two point lead");

  settleToServePhase(game);
  winPointForCpu(game);
  assert.deepEqual(game.state().score, { player: 11, cpu: 11 });
  assert.equal(game.state().screen, "playing");

  settleToServePhase(game);
  winPointForPlayer(game);
  assert.deepEqual(game.state().score, { player: 12, cpu: 11 });
  assert.equal(game.state().screen, "playing");

  settleToServePhase(game);
  winPointForPlayer(game);
  assert.deepEqual(game.state().score, { player: 13, cpu: 11 });
  assert.equal(game.state().screen, "over");
  assert.equal(game.state().winner, "player");
});

test("the last call and the winner reset for a new game", () => {
  const game = newGame({ difficulty: "easy" });
  for (let i = 0; i < 11; i++) {
    winPointForPlayer(game);
    if (game.state().screen === "over") break;
    settleToServePhase(game);
  }
  assert.equal(game.state().screen, "over");
  game.keyDown("Enter");
  const state = game.state();
  assert.equal(state.screen, "menu");
  assert.deepEqual(state.score, { player: 0, cpu: 0 });
  assert.equal(state.lastCall, null);
  assert.equal(state.winner, null);
  assert.equal(state.time, 0);
  assert.equal(state.difficulty, "easy", "the difficulty is kept");
});

test("the time counts up during a game and starts at 0 for a new one", () => {
  const game = newGame();
  game.advance(500);
  assert.equal(game.state().time, 0.5);
  game.startGame();
  assert.equal(game.state().time, 0);
  assert.equal(advanceUntil(game, () => game.state().time > 0), 1);
});
