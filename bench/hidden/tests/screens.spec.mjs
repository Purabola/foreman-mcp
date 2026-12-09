// Checks 32-33: pause and determinism.
// Source: GAME.md sections 14 (screens and keys) and 15 (test hook), plus
// section 13 (the seeded RNG).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

test("pause freezes the simulation", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  await H.step(page, 300);

  await H.press(page, "Escape");
  let state = await H.state(page);
  expect(state.screen).toBe("paused");

  const paused = await H.stateJson(page);
  await H.step(page, 1000);
  expect(await H.stateJson(page)).toBe(paused);

  await H.press(page, "Escape");
  state = await H.state(page);
  expect(state.screen).toBe("playing");
  expect(state.time).toBeGreaterThan(0);
});

// A fixed script of presses and steps, run inside the page so no round trip
// can interleave a real-time frame.
async function runDeterministicScript(page) {
  await H.open(page);
  return page.evaluate(() => {
    const game = window.__game;
    game.manual(true);
    game.seed(42);
    // Menu: three ArrowUp presses clamp at easy, two ArrowDown reach hard.
    game.press("ArrowUp");
    game.press("ArrowUp");
    game.press("ArrowUp");
    game.press("ArrowDown");
    game.press("ArrowDown");
    game.press("Enter");
    game.press("Space");

    const tick = 1000 / 120;
    for (let i = 0; i < 720; i++) {
      if (i === 40) game.press("KeyZ");
      if (i === 70) game.release("KeyZ");
      if (i === 120) game.press("ArrowRight");
      if (i === 200) game.release("ArrowRight");
      if (i === 240) game.press("ArrowLeft");
      if (i === 400) game.release("ArrowLeft");
      if (i === 420) game.press("KeyX");
      if (i === 450) game.release("KeyX");
      if (i === 480) game.press("KeyC");
      if (i === 520) game.release("KeyC");
      game.step(tick);
    }
    return JSON.stringify(game.state());
  });
}

test("same seed and script give the same state", async ({ page }) => {
  const first = await runDeterministicScript(page);
  const second = await runDeterministicScript(page);
  expect(second).toBe(first);
});
