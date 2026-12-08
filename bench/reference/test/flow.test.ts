// Screens (GAME.md section 14) and the stretch extras of GAME-stretch:
// mode toggle, doubles partners and the replay.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Game } from "../src/engine.ts";
import { advanceUntil, newGame, settleToServePhase, tick, winPointForPlayer } from "./support.ts";

test("the menu starts on normal, singles", () => {
  const game = new Game();
  const state = game.state();
  assert.equal(state.screen, "menu");
  assert.equal(state.difficulty, "normal");
  assert.equal(state.mode, "singles");
  assert.equal(state.phase, "serve");
  assert.equal(state.time, 0);
  assert.deepEqual(state.score, { player: 0, cpu: 0 });
  assert.equal(state.server, "player");
  assert.equal(state.serveSide, "right");
  assert.equal(state.rally, 0);
  assert.deepEqual(state.shuttle, { x: -3.2, y: 1, vx: 0, vy: 0, inPlay: false });
  assert.equal(state.player.x, -3.5);
  assert.equal(state.cpu.x, 3.5);
  assert.equal(state.partner.x, -1.5);
  assert.equal(state.cpuPartner.x, 1.5);
  assert.equal(state.lastHitter, null);
  assert.equal(state.lastCall, null);
  assert.equal(state.winner, null);
  assert.equal(state.replay.active, false);
  assert.equal(state.replay.frame, 0);
  assert.equal(state.replay.frames, 0);
});

test("the difficulty list clamps with no wrap", () => {
  const game = new Game();
  assert.equal(game.state().difficulty, "normal");
  game.keyDown("ArrowUp");
  assert.equal(game.state().difficulty, "easy");
  game.keyDown("ArrowUp");
  assert.equal(game.state().difficulty, "easy");
  game.keyDown("ArrowDown");
  assert.equal(game.state().difficulty, "normal");
  game.keyDown("ArrowDown");
  assert.equal(game.state().difficulty, "hard");
  game.keyDown("ArrowDown");
  assert.equal(game.state().difficulty, "hard");
});

test("Enter starts the game with the chosen difficulty", () => {
  const game = new Game();
  game.keyDown("ArrowDown");
  game.keyDown("Enter");
  const state = game.state();
  assert.equal(state.screen, "playing");
  assert.equal(state.difficulty, "hard");
  assert.equal(state.audio.lastSound, "crowd", "starting a game plays the crowd");
});

test("Escape pauses and resumes", () => {
  const game = newGame();
  game.advance(500);
  game.keyDown("Escape");
  assert.equal(game.state().screen, "paused");
  game.advance(1000);
  assert.equal(game.state().time, 0.5);
  game.keyDown("Escape");
  assert.equal(game.state().screen, "playing");
  game.advance(1000);
  assert.equal(game.state().time, 1.5);
});

test("the over screen ignores Escape and Enter returns to the menu", () => {
  const game = newGame({ difficulty: "easy" });
  for (let i = 0; i < 11; i++) {
    winPointForPlayer(game);
    if (game.state().screen === "over") break;
    settleToServePhase(game);
  }
  assert.equal(game.state().screen, "over");
  game.keyDown("Escape");
  assert.equal(game.state().screen, "over");
  game.keyDown("Enter");
  const state = game.state();
  assert.equal(state.screen, "menu");
  assert.equal(state.difficulty, "easy");
  assert.equal(state.replay.frames, 0);
});

test("ArrowLeft and ArrowRight toggle the mode in the menu", () => {
  const game = new Game();
  game.keyDown("ArrowLeft");
  assert.equal(game.state().mode, "doubles");
  game.keyDown("ArrowLeft");
  assert.equal(game.state().mode, "singles");
  game.keyDown("ArrowRight");
  assert.equal(game.state().mode, "doubles");
  game.keyDown("Enter");
  assert.equal(game.state().mode, "doubles");
  // The mode survives a return from the game-over screen.
  game.screen = "over";
  game.keyDown("Enter");
  assert.equal(game.state().mode, "doubles");
  assert.equal(game.state().screen, "menu");
});

test("in doubles the partners hold their home spots in the serve phase", () => {
  const game = newGame({ mode: "doubles" });
  const state = game.state();
  assert.equal(state.partner.x, -1.5);
  assert.equal(state.cpuPartner.x, 1.5);
  assert.equal(state.player.x, -3.5);
  assert.equal(state.cpu.x, 3.5);
});

test("the armed swing covers both player figures", () => {
  const game = newGame({ mode: "doubles" });
  game.launch({ x: -0.8, y: 2, vx: 0, vy: 0, by: "cpu" });
  game.keyDown("KeyZ");
  tick(game, 1);
  const state = game.state();
  assert.equal(state.lastHitter, "player", "the partner takes the shot the player cannot reach");
  assert.equal(state.rally, 2);
  assert.ok(state.shuttle.vx > 0, "the partner aims at the CPU half");
});

test("the partner never reaches past its clamp", () => {
  const game = newGame({ mode: "doubles" });
  game.launch({ x: -0.6, y: 2, vx: 0, vy: 0, by: "cpu" });
  game.keyDown("KeyZ");
  tick(game, 1);
  assert.equal(game.state().lastHitter, "cpu", "0.9 m away from the partner is out of reach");
});

test("the player's partner reacts to a CPU shot at the chosen difficulty", () => {
  const game = newGame({ mode: "doubles", difficulty: "hard" });
  game.launch({ x: -2, y: 1.5, vx: -6, vy: 6, by: "cpu" });
  tick(game, 5);
  assert.equal(game.state().partner.x, -1.5, "the reaction delay holds the partner still");
  tick(game, 40);
  assert.ok(game.state().partner.x < -1.5, "the partner chases a shot predicted in on its half");
  assert.ok(game.state().partner.x >= -3.35);
});

test("a replay cannot start before there is a rally to replay", () => {
  const game = newGame();
  game.keyDown("KeyR");
  assert.equal(game.state().replay.active, false);
  assert.equal(game.state().replay.frames, 0);
});

test("the point phase can replay the last rally at half speed", () => {
  const game = newGame();
  game.keyDown("Space");
  const ticks = advanceUntil(game, () => game.state().lastCall !== null && game.state().phase === "point", 600);
  assert.ok(ticks > 0);
  const frames = game.state().replay.frames;
  assert.ok(frames > 100, `the rally should have recorded frames, got ${frames}`);
  const frozen = game.state().time;

  game.keyDown("KeyR");
  let state = game.state();
  assert.equal(state.replay.active, true);
  assert.equal(state.replay.frame, 0);
  assert.equal(state.replay.frames, frames);

  tick(game, 2 * frames - 1);
  state = game.state();
  assert.equal(state.replay.active, true);
  assert.equal(state.replay.frame, frames - 1);
  assert.equal(state.time, frozen, "time holds still during a replay");
  assert.equal(state.phase, "point");

  tick(game, 1);
  state = game.state();
  assert.equal(state.replay.active, false);
  assert.equal(state.replay.frame, frames);
  assert.equal(state.phase, "point", "the game is back where it was");
  assert.equal(state.time, frozen);
});

test("Escape ends a replay early", () => {
  const game = newGame();
  game.keyDown("Space");
  advanceUntil(game, () => game.state().lastCall !== null && game.state().phase === "point", 600);
  game.keyDown("KeyR");
  assert.equal(game.state().replay.active, true);
  tick(game, 10);
  assert.ok(game.state().replay.frame > 0);
  game.keyDown("Escape");
  assert.equal(game.state().replay.active, false);
  assert.equal(game.state().screen, "playing");
});

test("the over screen can replay the last rally too", () => {
  const game = newGame({ difficulty: "easy" });
  for (let i = 0; i < 11; i++) {
    winPointForPlayer(game);
    if (game.state().screen === "over") break;
    settleToServePhase(game);
  }
  const state = game.state();
  assert.equal(state.screen, "over");
  assert.ok(state.replay.frames > 0);
  game.keyDown("KeyR");
  assert.equal(game.state().replay.active, true);
  tick(game, 10);
  assert.equal(game.state().replay.frame, 5, "one frame every two ticks");
  assert.equal(game.state().screen, "over");
});

test("the replay buffer is cleared when the next rally launches", () => {
  const game = newGame();
  game.keyDown("Space");
  advanceUntil(game, () => game.state().lastCall !== null && game.state().phase === "point", 600);
  assert.ok(game.state().replay.frames > 0);
  settleToServePhase(game);
  assert.ok(game.state().replay.frames > 0, "the buffer keeps the last rally through the serve phase");
  game.launch({ x: -3, y: 1, vx: 21, vy: 21, by: "player" });
  assert.equal(game.state().replay.frames, 0, "the new rally clears the buffer");
  tick(game, 5);
  assert.ok(game.state().replay.frames > 0);
});
