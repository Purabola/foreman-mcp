// Checks 15-25: movement, line calls, scoring and flow.
// Source: GAME.md sections 8 (movement), 10 (line calls), 11 (scoring and
// flow), 9 (serving), 3 (world lines).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

test("movement: speed and clamps", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  // 5.0 m/s for 500 ms from x = -3.5 (GAME.md section 8).
  await H.press(page, "ArrowRight");
  await H.step(page, 500);
  await H.release(page, "ArrowRight");
  let state = await H.state(page);
  expect(Math.abs(state.player.x - -1.0)).toBeLessThanOrEqual(0.05);

  // Three seconds of running reaches the right clamp at -0.2.
  await H.press(page, "ArrowRight");
  await H.step(page, 3000);
  await H.release(page, "ArrowRight");
  state = await H.state(page);
  expect(Math.abs(state.player.x - -0.2)).toBeLessThanOrEqual(0.05);

  // Long run left reaches the left clamp at -6.7.
  await H.press(page, "ArrowLeft");
  await H.step(page, 3000);
  await H.release(page, "ArrowLeft");
  state = await H.state(page);
  expect(Math.abs(state.player.x - -6.7)).toBeLessThanOrEqual(0.05);
});

test("line call: landing exactly on the back line is in", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  await H.launch(page, { x: 6.7, y: 0.2, vx: 0, vy: -1, by: "player" });
  const state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("in");
  expect(state.lastCall.x).toBeCloseTo(6.7, 6);
  expect(state.lastCall.winner).toBe("player");
});

test("line call: beyond the back line is out", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  await H.launch(page, { x: 6.75, y: 0.2, vx: 0, vy: -1, by: "player" });
  const state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("out");
  expect(state.lastCall.x).toBeCloseTo(6.75, 6);
  expect(state.lastCall.winner).toBe("cpu");
});

test("short serve: 1.98 is in, 1.95 is short", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  // GAME.md section 10b: a serve landing exactly on the short service line is
  // in, anything inside it is short. lastCall keeps its old value until the
  // next call, so wait for the shuttle to leave play instead.
  await H.launch(page, { x: 1.98, y: 0.2, vx: 0, vy: -1, by: "player", serve: true });
  let state = await H.stepUntil(page, (s) => !s.shuttle.inPlay, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("in");
  expect(state.lastCall.x).toBeCloseTo(1.98, 6);
  expect(state.lastCall.winner).toBe("player");

  await H.waitNextServe(page);
  await H.launch(page, { x: 1.95, y: 0.2, vx: 0, vy: -1, by: "player", serve: true });
  state = await H.stepUntil(page, (s) => !s.shuttle.inPlay, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("short");
  expect(state.lastCall.x).toBeCloseTo(1.95, 6);
  expect(state.lastCall.winner).toBe("cpu");
});

test("net call: crossing below the tape loses the rally", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  // GAME.md section 10a: the reported point is x = 0 and the net sound plays.
  await H.launch(page, { x: -0.5, y: 1.0, vx: 4, vy: 0, by: "player" });
  const state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("net");
  expect(state.lastCall.x).toBe(0);
  expect(state.lastCall.winner).toBe("cpu");
  expect(state.audio.lastSound).toBe("net");
});

test("own-half landing without crossing the net is a net call", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  // GAME.md section 10b: landing on the last hitter's own half is "net".
  await H.launch(page, { x: -3, y: 0.5, vx: 0, vy: -1, by: "player" });
  const state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("net");
  expect(state.lastCall.winner).toBe("cpu");
});

test("rally scoring: server and serve side follow the score", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  await H.pointTo(page, "player");
  let state = await H.state(page);
  expect(state.score).toEqual({ player: 1, cpu: 0 });
  expect(state.server).toBe("player");
  expect(state.serveSide).toBe("left"); // server's score 1 is odd

  await H.pointTo(page, "cpu");
  state = await H.state(page);
  expect(state.score).toEqual({ player: 1, cpu: 1 });
  expect(state.server).toBe("cpu");
  expect(state.serveSide).toBe("left"); // server's score 1 is odd

  await H.pointTo(page, "cpu");
  state = await H.state(page);
  expect(state.score).toEqual({ player: 1, cpu: 2 });
  expect(state.server).toBe("cpu");
  expect(state.serveSide).toBe("right"); // server's score 2 is even
});

test("point phase lasts 1.0 s, then the figures reset", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  await H.launch(page, { x: 3, y: 0.2, vx: 0, vy: -1, by: "cpu" });

  await H.stepUntil(page, (s) => s.phase === "point", { maxTicks: 60, label: "point phase" });

  await H.step(page, 950);
  let state = await H.state(page);
  expect(state.phase).toBe("point");

  await H.step(page, 100);
  state = await H.state(page);
  expect(state.phase).toBe("serve");
  expect(state.rally).toBe(0);
  expect(state.player.x).toBeCloseTo(-3.5, 6);
  expect(state.cpu.x).toBeCloseTo(3.5, 6);
});

test("game to 11 ends the game", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  for (let i = 0; i < 11; i++) await H.pointTo(page, "player");

  let state = await H.state(page);
  expect(state.score).toEqual({ player: 11, cpu: 0 });
  expect(state.screen).toBe("over");
  expect(state.winner).toBe("player");
  expect(state.phase).toBe("rally"); // section 11: the phase stays "rally"

  // GAME.md section 14: Enter returns to the menu and keeps the difficulty.
  await H.press(page, "Enter");
  state = await H.state(page);
  expect(state.screen).toBe("menu");
  expect(state.difficulty).toBe("normal");
});

test("win by 2: 11-10 is not over, 12-10 is", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  for (let i = 0; i < 20; i++) await H.pointTo(page, i % 2 === 0 ? "player" : "cpu");
  let state = await H.state(page);
  expect(state.score).toEqual({ player: 10, cpu: 10 });

  await H.pointTo(page, "player");
  state = await H.state(page);
  expect(state.score).toEqual({ player: 11, cpu: 10 });
  expect(state.screen).toBe("playing");
  expect(state.winner).toBeNull();

  await H.pointTo(page, "player");
  state = await H.state(page);
  expect(state.score).toEqual({ player: 12, cpu: 10 });
  expect(state.screen).toBe("over");
  expect(state.winner).toBe("player");
});

test("cap at 15: 14-14 is ended by the next point", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  for (let i = 0; i < 28; i++) await H.pointTo(page, i % 2 === 0 ? "player" : "cpu");
  let state = await H.state(page);
  expect(state.score).toEqual({ player: 14, cpu: 14 });

  await H.pointTo(page, "player");
  state = await H.state(page);
  expect(state.score).toEqual({ player: 15, cpu: 14 });
  expect(state.screen).toBe("over");
  expect(state.winner).toBe("player");
});
