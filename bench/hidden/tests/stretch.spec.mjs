// Stretch checks (only with --stretch).
// Source: bench/stretch/GAME-stretch.md sections 1 (mode, doubles) and
// 2 (replay).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

const stretchEnabled = process.env.BENCH_STRETCH === "1";
test.skip(!stretchEnabled, "stretch suite disabled (run run.mjs with --stretch)");

async function startDoubles(page) {
  await H.open(page);
  await page.evaluate(() => window.__game.manual(true));
  const menu = await H.state(page);
  if (menu.mode !== "singles") await H.press(page, "ArrowLeft");
  await H.press(page, "ArrowRight");
  const doublesMenu = await H.state(page);
  if (doublesMenu.mode !== "doubles") throw new Error(`expected doubles mode, got ${doublesMenu.mode}`);
  await H.press(page, "Enter");
  const state = await H.state(page);
  if (state.screen !== "playing") throw new Error(`Enter did not start the game (${state.screen})`);
  return state;
}

test("stretch mode toggles in the menu", async ({ page }) => {
  await H.open(page);
  expect((await H.state(page)).mode).toBe("singles");

  await H.press(page, "ArrowRight");
  expect((await H.state(page)).mode).toBe("doubles");

  await H.press(page, "ArrowLeft");
  expect((await H.state(page)).mode).toBe("singles");

  await H.press(page, "ArrowLeft");
  expect((await H.state(page)).mode).toBe("doubles");

  await H.press(page, "ArrowRight");
  expect((await H.state(page)).mode).toBe("singles");
});

test("stretch doubles keeps partners inside their clamps", async ({ page }) => {
  await H.open(page);
  await page.evaluate(() => window.__game.manual(true));
  const singles = await H.state(page);
  expect(singles.mode).toBe("singles");
  expect(singles.partner.x).toBeCloseTo(-1.5, 6);
  expect(singles.cpuPartner.x).toBeCloseTo(1.5, 6);

  const state = await startDoubles(page);
  expect(state.mode).toBe("doubles");
  expect(state.partner.x).toBeGreaterThanOrEqual(-3.35);
  expect(state.partner.x).toBeLessThanOrEqual(-0.2);
  expect(state.cpuPartner.x).toBeGreaterThanOrEqual(0.2);
  expect(state.cpuPartner.x).toBeLessThanOrEqual(3.35);
  expect(state.partner.x).toBeCloseTo(-1.5, 6);
  expect(state.cpuPartner.x).toBeCloseTo(1.5, 6);
});

test("stretch doubles long service line: 6.2 is out", async ({ page }) => {
  await startDoubles(page);
  // GAME.md-stretch section 1: in doubles a serve past 5.94 on the receiver's
  // half is out.
  await H.launch(page, { x: 6.2, y: 0.2, vx: 0, vy: -1, by: "player", serve: true });
  const state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "call" });
  expect(state.lastCall.call).toBe("out");
  expect(state.lastCall.x).toBeCloseTo(6.2, 6);
  expect(state.lastCall.winner).toBe("cpu");
});

test("stretch replay: KeyR in the point phase plays the rally back", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  await H.launch(page, { x: 3, y: 0.2, vx: 0, vy: -1, by: "player" });
  let state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "call" });
  expect(state.phase).toBe("point");
  expect(state.replay.frames).toBeGreaterThan(0);
  const frames = state.replay.frames;

  await H.press(page, "KeyR");
  state = await H.state(page);
  expect(state.replay.active).toBe(true);
  expect(state.replay.frame).toBe(0);
  expect(state.replay.frames).toBe(frames);

  let steps = 0;
  while (state.replay.active && steps < frames * 2 + 120) {
    state = await H.stepState(page, H.TICK_MS);
    steps++;
  }
  expect(state.replay.active).toBe(false);
  expect(state.replay.frame).toBe(frames);
  expect(state.phase).toBe("point");

  // The flow resumes: the point timer finishes and the next serve starts.
  state = await H.waitNextServe(page);
  expect(state.phase).toBe("serve");
  expect(state.screen).toBe("playing");
});
