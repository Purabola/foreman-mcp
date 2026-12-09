// Checks 26-31: serving and the CPU opponent.
// Source: GAME.md sections 9 (serving), 12 (CPU opponent), 6 (shots),
// 10 (line calls), 11 (scoring).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

test("cpu serve fires 0.6 s into the serve phase", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  // Give the CPU a point so it serves the next rally (GAME.md section 11).
  await H.launch(page, { x: -3, y: 0.2, vx: 0, vy: -1, by: "player" });
  await H.stepUntil(page, (s) => s.phase === "point", { maxTicks: 60, label: "point phase" });
  await H.step(page, 1000); // the point phase is exactly 120 ticks

  let state = await H.state(page);
  expect(state.phase).toBe("serve");
  expect(state.server).toBe("cpu");

  await H.step(page, 500);
  state = await H.state(page);
  expect(state.shuttle.inPlay, "the CPU must not serve before 0.6 s").toBe(false);

  // The serve fires in the timers step of tick 72; allow one tick of slop for
  // where the phase boundary was observed.
  let steps = 0;
  while (!state.shuttle.inPlay && steps < 60) {
    state = await H.stepState(page, H.TICK_MS);
    steps++;
  }
  expect(state.shuttle.inPlay, "the CPU must serve").toBe(true);
  expect(steps).toBeGreaterThanOrEqual(10);
  expect(steps).toBeLessThanOrEqual(13);

  expect(state.phase).toBe("rally");
  expect(state.rally).toBe(1);
  expect(state.lastHitter).toBe("cpu");
  expect(state.shuttle.vx).toBeLessThan(0);
  expect(state.shuttle.vy).toBeGreaterThan(0);
  const speed = H.speedOf(state.shuttle.vx, state.shuttle.vy);
  expect(Math.abs(speed - 26)).toBeLessThanOrEqual(0.26); // serve velocity
  expect(state.audio.lastSound).toBe("hit");
});

test("player serve launches at once with Space", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  const before = await H.state(page);
  expect(before.phase).toBe("serve");
  expect(before.server).toBe("player");

  await H.press(page, "Space");
  const state = await H.state(page);
  expect(state.phase).toBe("rally");
  expect(state.shuttle.inPlay).toBe(true);
  expect(state.rally).toBe(1);
  expect(state.lastHitter).toBe("player");
  expect(state.audio.lastSound).toBe("hit");

  // GAME.md section 9: the serve launches from x = server.x + 0.3, y = 1.
  expect(state.shuttle.x).toBeCloseTo(-3.2, 6);
  expect(state.shuttle.y).toBeCloseTo(1.0, 6);
  expect(state.shuttle.vx).toBeCloseTo(18.38, 1);
  expect(state.shuttle.vy).toBeCloseTo(18.38, 1);
  const speed = H.speedOf(state.shuttle.vx, state.shuttle.vy);
  expect(Math.abs(speed - 26)).toBeLessThanOrEqual(0.26);
});

async function expectCpuReturn(page, difficulty) {
  await H.open(page);
  await H.startGame(page, difficulty);
  await H.press(page, "Space");

  const hit = await H.stepUntil(page, (s) => s.lastHitter === "cpu" && s.rally === 2, {
    maxTicks: 480,
    label: `${difficulty} CPU return`,
  });
  expect(hit.time, "the CPU must return within 4 s").toBeLessThanOrEqual(4 + 1e-6);
  expect(hit.phase).toBe("rally");

  if (!hit.shuttle.inPlay) {
    expect(hit.lastCall.call).toBe("in");
    expect(hit.lastCall.x).toBeLessThan(0);
    expect(hit.lastCall.x).toBeGreaterThanOrEqual(-6.7);
    return;
  }

  const landing = H.predict(hit.shuttle.x, hit.shuttle.y, hit.shuttle.vx, hit.shuttle.vy);
  expect(landing.timeout).toBeUndefined();
  expect(landing.call, "the CPU return must not hit the net").not.toBe("net");
  expect(landing.x).toBeLessThan(0);
  expect(landing.x).toBeGreaterThanOrEqual(-6.7 - 0.05);
}

test("cpu returns the player serve on easy", async ({ page }) => {
  await expectCpuReturn(page, "easy");
});

test("cpu returns the player serve on normal", async ({ page }) => {
  await expectCpuReturn(page, "normal");
});

test("cpu returns the player serve on hard", async ({ page }) => {
  await expectCpuReturn(page, "hard");
});

test("cpu does not chase a shot the integrator calls out", async ({ page }) => {
  await H.open(page);
  await H.startGame(page, "easy");

  // This player shot lands at about 7.5 m; the CPU's prediction is not-in, so
  // it never hits (GAME.md section 12).
  const shot = { x: -1, y: 2.5, vx: 18, vy: 9, by: "player" };
  const predicted = H.predict(shot.x, shot.y, shot.vx, shot.vy);
  expect(predicted.timeout).toBeUndefined();
  expect(predicted.call).toBeNull();
  expect(predicted.x).toBeGreaterThan(6.7);

  await H.launch(page, shot);
  const landed = await H.stepUntil(page, (s) => s.lastCall !== null, {
    maxTicks: 600,
    label: "landing",
  });
  expect(landed.lastHitter).toBe("player");
  expect(landed.lastCall.call).toBe("out");
  expect(landed.lastCall.winner).toBe("cpu");
  expect(Math.abs(landed.lastCall.x - predicted.x)).toBeLessThanOrEqual(0.1);
});
