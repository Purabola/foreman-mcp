// GAME.md section 10 and the doubles long service line: every call case, both
// as a pure rule and driven through the engine.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NET_HEIGHT,
  callForLanding,
  floorCrossing,
  netCrossing,
} from "../src/physics.ts";
import { advanceUntil, newGame } from "./support.ts";

// ---- the rules on their own -------------------------------------------------

test("a landing exactly on 6.7 is in, a landing past it is out", () => {
  assert.deepEqual(callForLanding(6.7, "player", false, "singles"), { call: "in", winner: "player" });
  assert.deepEqual(callForLanding(6.7 + 1e-6, "player", false, "singles"), { call: "out", winner: "cpu" });
  assert.deepEqual(callForLanding(-6.7, "cpu", false, "singles"), { call: "in", winner: "cpu" });
  assert.deepEqual(callForLanding(-6.7 - 1e-6, "cpu", false, "singles"), { call: "out", winner: "player" });
  assert.deepEqual(callForLanding(6.740, "player", false, "singles"), { call: "out", winner: "cpu" });
});

test("a clearance landing in on the opponent's half wins the rally", () => {
  assert.deepEqual(callForLanding(3.2, "player", false, "singles"), { call: "in", winner: "player" });
  assert.deepEqual(callForLanding(-3.2, "cpu", false, "singles"), { call: "in", winner: "cpu" });
});

test("a serve short of 1.98 is short, a serve on 1.98 is in", () => {
  assert.deepEqual(callForLanding(1.95, "player", true, "singles"), { call: "short", winner: "cpu" });
  assert.deepEqual(callForLanding(1.97, "player", true, "singles"), { call: "short", winner: "cpu" });
  assert.deepEqual(callForLanding(1.98, "player", true, "singles"), { call: "in", winner: "player" });
  assert.deepEqual(callForLanding(1.9900001, "player", true, "singles"), { call: "in", winner: "player" });
  // Short only applies to a serve's own flight.
  assert.deepEqual(callForLanding(1.5, "player", false, "singles"), { call: "in", winner: "player" });
});

test("a shot that lands on the last hitter's own half is a net call", () => {
  assert.deepEqual(callForLanding(-3, "player", false, "singles"), { call: "net", winner: "cpu" });
  assert.deepEqual(callForLanding(3, "cpu", false, "singles"), { call: "net", winner: "player" });
  // The own-half rule is checked before the |x| > 6.7 rule.
  assert.deepEqual(callForLanding(-8, "player", false, "singles"), { call: "net", winner: "cpu" });
  assert.deepEqual(callForLanding(8, "cpu", false, "singles"), { call: "net", winner: "player" });
});

test("in doubles a serve past 5.94 is out, and 5.94 exactly is in", () => {
  assert.deepEqual(callForLanding(5.94, "player", true, "doubles"), { call: "in", winner: "player" });
  assert.deepEqual(callForLanding(5.9401, "player", true, "doubles"), { call: "out", winner: "cpu" });
  assert.deepEqual(callForLanding(6.2, "player", true, "doubles"), { call: "out", winner: "cpu" });
  // The same landing is in during singles, and for a non-serve in doubles.
  assert.deepEqual(callForLanding(6.2, "player", true, "singles"), { call: "in", winner: "player" });
  assert.deepEqual(callForLanding(6.2, "player", false, "doubles"), { call: "in", winner: "player" });
});

test("the net crossing is interpolated only when the sign of x changes", () => {
  assert.equal(netCrossing(-1, 3, 1, 3.2), 3.1);
  assert.equal(netCrossing(1, 3, -1, 3.2), 3.1);
  assert.equal(netCrossing(1, 3, 2, 3.2), null);
  assert.equal(netCrossing(-2, 3, -1, 3.2), null);
});

test("the floor crossing is interpolated linearly", () => {
  assert.ok(Math.abs(floorCrossing(-2, 2, -1, 0) - -1) < 1e-12);
  assert.ok(Math.abs(floorCrossing(-2, 4, -1, 0) - -1) < 1e-12);
  assert.ok(Math.abs(floorCrossing(0, 1, 4, -1) - 2) < 1e-12);
});

// ---- the same calls, driven through the engine -----------------------------

test("a shuttle that crosses below the net tape is a net call", () => {
  const game = newGame({ difficulty: "easy" });
  game.launch({ x: -3, y: 1, vx: 26, vy: 0, by: "player" });
  const ticks = advanceUntil(game, () => game.state().lastCall !== null);
  assert.ok(ticks > 0);
  const state = game.state();
  assert.equal(state.lastCall?.call, "net");
  assert.equal(state.lastCall?.winner, "cpu");
  assert.equal(state.lastCall?.x, 0);
  assert.ok(state.shuttle.y <= NET_HEIGHT);
  assert.ok(state.shuttle.y > 0);
  assert.equal(state.shuttle.x, 0);
  assert.equal(state.shuttle.inPlay, false);
  assert.equal(state.audio.lastSound, "net");
  assert.equal(state.score.cpu, 1);
});

test("a landing on the last hitter's own half is a net call at the landing point", () => {
  const game = newGame({ difficulty: "easy" });
  // Lands at about -7.6, beyond the back line but on the hitter's own half: the
  // own-half rule of section 10b is checked before the |x| > 6.7 rule.
  game.launch({ x: -3, y: 2, vx: -8, vy: 3, by: "player" });
  const ticks = advanceUntil(game, () => game.state().lastCall !== null);
  assert.ok(ticks > 0);
  const state = game.state();
  assert.equal(state.lastCall?.call, "net");
  assert.equal(state.lastCall?.winner, "cpu");
  assert.ok((state.lastCall?.x as number) < -6.7);
  assert.equal(state.shuttle.y, 0);
  assert.equal(state.shuttle.x, state.lastCall?.x);
  assert.equal(state.audio.lastSound, "net", "a call named net plays the net sound");
});

test("a landing past the back line is out", () => {
  const game = newGame({ difficulty: "easy" });
  game.launch({ x: -3, y: 1, vx: 28, vy: 12, by: "player" });
  advanceUntil(game, () => game.state().lastCall !== null);
  const state = game.state();
  assert.equal(state.lastCall?.call, "out");
  assert.equal(state.lastCall?.winner, "cpu");
  assert.ok((state.lastCall?.x as number) > 6.7);
  assert.equal(state.shuttle.y, 0);
  assert.equal(state.audio.lastSound, "thud");
  assert.equal(state.score.cpu, 1);
});

test("a serve landing short of the short service line is short", () => {
  const game = newGame({ difficulty: "easy" });
  game.launch({ x: -1.6, y: 1, vx: 5, vy: 6, by: "player", serve: true });
  advanceUntil(game, () => game.state().lastCall !== null);
  const state = game.state();
  assert.equal(state.lastCall?.call, "short");
  assert.equal(state.lastCall?.winner, "cpu");
  assert.ok((state.lastCall?.x as number) > 0 && (state.lastCall?.x as number) < 1.98);
  assert.equal(state.score.cpu, 1);
});

test("the same serve is in when it lands past 1.98", () => {
  const game = newGame({ difficulty: "easy" });
  // A steep, fast serve: it lands at about 2.5 in 46 ticks, before the CPU's
  // 60 tick reaction timer runs out, so the CPU cannot answer it.
  game.launch({ x: -0.5, y: 2.6, vx: 12, vy: -8, by: "player", serve: true });
  advanceUntil(game, () => game.state().lastCall !== null);
  const state = game.state();
  assert.equal(state.lastCall?.call, "in");
  assert.equal(state.lastCall?.winner, "player");
  assert.ok((state.lastCall?.x as number) > 1.98);
  assert.equal(state.score.player, 1);
});

test("a serve past the doubles long service line is out only in doubles", () => {
  const singles = newGame({ difficulty: "easy", mode: "singles" });
  singles.launch({ x: -3.2, y: 1, vx: 24, vy: 11.5, by: "player", serve: true });
  advanceUntil(singles, () => singles.state().lastCall !== null);
  assert.equal(singles.state().lastCall?.call, "in");

  const doubles = newGame({ difficulty: "easy", mode: "doubles" });
  doubles.launch({ x: -3.2, y: 1, vx: 24, vy: 11.5, by: "player", serve: true });
  advanceUntil(doubles, () => doubles.state().lastCall !== null);
  const call = doubles.state().lastCall;
  assert.equal(call?.call, "out");
  assert.equal(call?.winner, "cpu");
  assert.ok((call?.x as number) > 5.94 && (call?.x as number) < 6.7);
});

test("after a call the shuttle stops where the call put it and leaves play", () => {
  const game = newGame({ difficulty: "easy" });
  game.launch({ x: -3, y: 1, vx: 28, vy: 12, by: "player" });
  advanceUntil(game, () => game.state().lastCall !== null);
  const landed = game.state();
  const before = { x: landed.shuttle.x, y: landed.shuttle.y };
  game.advance(500);
  const after = game.state();
  assert.deepEqual({ x: after.shuttle.x, y: after.shuttle.y }, before);
  assert.equal(after.shuttle.inPlay, false);
});
