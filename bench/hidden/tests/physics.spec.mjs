// Checks 5-6: shuttle flight matches the GAME.md integrator.
// Source: GAME.md section 5 (shuttle physics), section 4 (fixed timestep).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

test("fall matches the integrator", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  // 500 ms is exactly 60 ticks (GAME.md section 4).
  await H.launch(page, { x: -3, y: 6, vx: 0, vy: 0, by: "cpu" });
  const state = await H.stepState(page, 500);
  const expected = H.advance(-3, 6, 0, 0, 60);

  expect(Math.abs(state.shuttle.y - expected.y), "y after 0.5 s").toBeLessThanOrEqual(0.05);
  expect(
    Math.abs(state.shuttle.vy - expected.vy),
    "vy after 0.5 s",
  ).toBeLessThanOrEqual(Math.max(0.05, Math.abs(expected.vy) * 0.01));
  expect(Math.abs(state.shuttle.vx - expected.vx)).toBeLessThanOrEqual(0.05);
});

test("terminal speed is sqrt(g / k)", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  // Dropped from high up for 4 s (480 ticks): drag caps the fall speed.
  await H.launch(page, { x: -3, y: 60, vx: 0, vy: 0, by: "cpu" });
  const state = await H.stepState(page, 4000);
  const speed = Math.abs(state.shuttle.vy);

  expect(speed, "terminal fall speed").toBeGreaterThanOrEqual(6.7);
  expect(speed, "terminal fall speed").toBeLessThanOrEqual(6.9);

  const expected = H.advance(-3, 60, 0, 0, 480);
  expect(Math.abs(state.shuttle.vy - expected.vy)).toBeLessThanOrEqual(0.05);
  expect(Math.abs(state.shuttle.y - expected.y)).toBeLessThanOrEqual(0.05);
});
