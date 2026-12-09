// Checks 35-36: the court really is drawn and it moves.
// Source: GAME.md sections 16 (art) and 2 (canvas).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

test("canvas is drawn, not blank", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  await H.step(page, 200);

  const sample = await H.sampleCanvas(page);
  expect(sample.total).toBe(960 * 540);
  // Quantised to 4 bits per channel: a real court, figures, net and score
  // board give many colours and no single fill covering everything.
  expect(sample.distinct).toBeGreaterThanOrEqual(8);
  expect(sample.topShare).toBeLessThanOrEqual(0.9);
});

test("canvas changes during a rally", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  await H.press(page, "Space");
  await H.step(page, 100);

  const first = await H.sampleCanvas(page);
  await H.step(page, 200);
  const second = await H.sampleCanvas(page);

  expect(second.hash).not.toBe(first.hash);
});
