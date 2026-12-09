// Checks 1-4: the test hook, the menu, the start state and the manual clock.
// Source: GAME.md sections 14 (screens and keys), 15 (test hook), 4 (time),
// 8 (serve-phase reset) and 9 (serving).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

function expectNumber(value, label) {
  expect(typeof value, `${label} must be a number`).toBe("number");
  expect(Number.isFinite(value), `${label} must be finite`).toBe(true);
}

test("hook api: window.__game, canvas, state shape", async ({ page }) => {
  await H.open(page);

  // GAME.md section 15: exactly these seven methods.
  for (const method of ["seed", "manual", "step", "press", "release", "launch", "state"]) {
    const kind = await page.evaluate((name) => typeof window.__game[name], method);
    expect(kind, `window.__game.${method} must be a function`).toBe("function");
  }

  // GAME.md section 2: the canvas exists from page load with these dimensions.
  const canvas = await page.evaluate(() => {
    const element = document.querySelector("canvas#court");
    return element ? { width: element.width, height: element.height } : null;
  });
  expect(canvas, "canvas#court must exist on load").not.toBeNull();
  expect(canvas.width).toBe(960);
  expect(canvas.height).toBe(540);

  // GAME.md section 15: state() is a fresh plain JSON-serialisable snapshot.
  const raw = await page.evaluate(() => JSON.stringify(window.__game.state()));
  const state = JSON.parse(raw);

  expect(["menu", "playing", "paused", "over"]).toContain(state.screen);
  expect(state.screen).toBe("menu");
  expect(["easy", "normal", "hard"]).toContain(state.difficulty);
  expect(state.difficulty).toBe("normal");
  expect(["serve", "rally", "point"]).toContain(state.phase);
  expectNumber(state.time, "time");
  expect(typeof state.score).toBe("object");
  expectNumber(state.score.player, "score.player");
  expectNumber(state.score.cpu, "score.cpu");
  expect(["player", "cpu"]).toContain(state.server);
  expect(["right", "left"]).toContain(state.serveSide);
  expectNumber(state.rally, "rally");
  expect(typeof state.shuttle).toBe("object");
  expectNumber(state.shuttle.x, "shuttle.x");
  expectNumber(state.shuttle.y, "shuttle.y");
  expectNumber(state.shuttle.vx, "shuttle.vx");
  expectNumber(state.shuttle.vy, "shuttle.vy");
  expect(typeof state.shuttle.inPlay).toBe("boolean");
  expectNumber(state.player.x, "player.x");
  expectNumber(state.cpu.x, "cpu.x");
  expect([null, "player", "cpu"]).toContain(state.lastHitter);
  expect(state.lastCall === null || typeof state.lastCall === "object").toBe(true);
  expect([null, "player", "cpu"]).toContain(state.winner);
  expect(typeof state.audio).toBe("object");
  expectNumber(state.audio.created, "audio.created");
  expect([null, "hit", "smash", "thud", "net", "crowd"]).toContain(state.audio.lastSound);

  // GAME.md section 15: the menu holds the defaults of a new game.
  expect(state.phase).toBe("serve");
  expect(state.time).toBe(0);
  expect(state.score).toEqual({ player: 0, cpu: 0 });
  expect(state.server).toBe("player");
  expect(state.serveSide).toBe("right");
  expect(state.rally).toBe(0);
  expect(state.shuttle.inPlay).toBe(false);
  expect(state.shuttle.x).toBeCloseTo(-3.2, 6);
  expect(state.shuttle.y).toBeCloseTo(1.0, 6);
  expect(state.shuttle.vx).toBe(0);
  expect(state.shuttle.vy).toBe(0);
  expect(state.player.x).toBeCloseTo(-3.5, 6);
  expect(state.cpu.x).toBeCloseTo(3.5, 6);
  expect(state.lastHitter).toBeNull();
  expect(state.lastCall).toBeNull();
  expect(state.winner).toBeNull();
});

test("menu difficulty: arrows clamp without wrapping", async ({ page }) => {
  // GAME.md section 14: normal at load, ArrowUp toward easy, ArrowDown toward
  // hard, clamped with no wrap.
  await H.open(page);
  await H.press(page, "ArrowUp");
  expect((await H.state(page)).difficulty).toBe("easy");
  await H.press(page, "ArrowUp");
  expect((await H.state(page)).difficulty).toBe("easy");
  await H.press(page, "ArrowDown");
  expect((await H.state(page)).difficulty).toBe("normal");
  await H.press(page, "ArrowDown");
  expect((await H.state(page)).difficulty).toBe("hard");
  await H.press(page, "ArrowDown");
  expect((await H.state(page)).difficulty).toBe("hard");
});

test("start state: Enter resets a fresh game", async ({ page }) => {
  // GAME.md section 14 (Enter) and section 8 (serve-phase reset).
  await H.open(page);
  const state = await H.startGame(page, "normal");

  expect(state.screen).toBe("playing");
  expect(state.phase).toBe("serve");
  expect(state.score).toEqual({ player: 0, cpu: 0 });
  expect(state.server).toBe("player");
  expect(state.serveSide).toBe("right");
  expect(state.rally).toBe(0);
  expect(state.time).toBe(0);
  expect(state.shuttle.inPlay).toBe(false);
  expect(state.player.x).toBeCloseTo(-3.5, 6);
  expect(state.cpu.x).toBeCloseTo(3.5, 6);
  expect(state.lastHitter).toBeNull();
  expect(state.lastCall).toBeNull();
  expect(state.winner).toBeNull();

  // GAME.md section 9: the held shuttle sits at server.x + 0.3 * dir, y = 1.
  expect(state.shuttle.x).toBeCloseTo(-3.2, 6);
  expect(state.shuttle.y).toBeCloseTo(1.0, 6);
  expect(state.shuttle.vx).toBe(0);
  expect(state.shuttle.vy).toBe(0);
});

test("manual and step: the accumulator is exact", async ({ page }) => {
  // GAME.md section 4: manual(true) stops the real-time loop; step(ms) uses
  // the same integer accumulator, so 1000 ms is exactly 120 ticks.
  await H.open(page);
  await H.startGame(page);

  const before = (await H.state(page)).time;
  await page.waitForTimeout(400);
  const after = (await H.state(page)).time;
  expect(after).toBe(before);

  await H.step(page, 1000);
  const oneSecond = (await H.state(page)).time;
  expect(Math.abs(oneSecond - before - 1)).toBeLessThan(1e-6);

  // 12 x 5 ms = 60 ms = 7.2 ticks; the accumulator yields 7 ticks.
  const t0 = (await H.state(page)).time;
  for (let i = 0; i < 12; i++) await H.step(page, 5);
  const t1 = (await H.state(page)).time;
  expect(Math.abs(t1 - t0 - 7 / 120)).toBeLessThan(1e-9);
});
