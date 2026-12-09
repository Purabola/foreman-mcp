// Checks 7-14: shots, reach and the swing window.
// Source: GAME.md sections 6 (shots), 7 (reach and hitting), 5 (physics),
// 10 (line calls), 12 (the CPU never chases a predicted out).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

function expectShot(velocity, name) {
  const table = H.SHOT_TABLE[name];
  const speed = H.speedOf(velocity.vx, velocity.vy);
  const angle = H.angleOf(velocity.vx, velocity.vy);
  expect(Math.abs(speed - table.speed), `${name} speed`).toBeLessThanOrEqual(table.speed * 0.01);
  expect(Math.abs(angle - table.angle), `${name} angle`).toBeLessThanOrEqual(0.5);
}

// Launches a shuttle at the player and presses one swing key. The hit fires in
// step 3 and the same tick integrates in step 4 (GAME.md section 18), so the
// launch velocity is recovered by undoing exactly one tick.
async function contactShot(page, key, launchOptions = { x: -3.5, y: 2.9, vx: 0, vy: 0, by: "cpu" }) {
  await H.launch(page, launchOptions);
  await H.press(page, key);
  const before = await H.state(page);
  const after = await H.stepState(page, H.TICK_MS);
  expect(after.lastHitter, `${key} must connect on the next tick`).toBe("player");
  return { before, after, velocity: H.undoOneTick(after.shuttle.vx, after.shuttle.vy) };
}

test("drag shortens a clear", async ({ page }) => {
  await H.open(page);
  await H.startGame(page, "easy");
  await H.playerToRightClamp(page);

  // Drop the shuttle onto the player at the right clamp. A clear from x = -0.3
  // lands beyond the back line, so the CPU's prediction is not-in and it never
  // chases (GAME.md section 12); the clear's landing call is therefore clean.
  await H.launch(page, { x: -0.3, y: 5, vx: 0, vy: 0, by: "cpu" });

  let previous = await H.state(page);
  let contact = null;
  let pressed = false;
  for (let i = 0; i < 400; i++) {
    const next = await H.stepState(page, H.TICK_MS);
    if (next.lastHitter === "player" && previous.lastHitter === "cpu") {
      contact = previous;
      break;
    }
    if (!pressed && next.shuttle.y <= 3.5) {
      await H.press(page, "KeyZ");
      pressed = true;
    }
    previous = next;
  }
  expect(contact, "the player clear must connect").not.toBeNull();
  expect(contact.shuttle.y).toBeGreaterThanOrEqual(0.3);
  expect(contact.shuttle.y).toBeLessThanOrEqual(2.9);

  const predicted = H.predict(contact.shuttle.x, contact.shuttle.y, 21.21, 21.21);
  expect(predicted.timeout).toBeUndefined();
  expect(predicted.call, "this clear must land past the back line").toBeNull();
  expect(predicted.x).toBeGreaterThan(6.7);

  const landed = await H.stepUntil(page, (s) => s.lastCall !== null, {
    maxTicks: 600,
    label: "clear landing",
  });
  expect(landed.lastHitter).toBe("player");
  expect(landed.lastCall.call).toBe("out");
  expect(landed.lastCall.winner).toBe("cpu");
  expect(Math.abs(landed.lastCall.x - predicted.x)).toBeLessThanOrEqual(0.1);

  // Quadratic drag must cut the flight far below the drag-free range.
  const travelled = Math.abs(landed.lastCall.x - contact.shuttle.x);
  const noDragRange = (21.21 * (21.21 + Math.sqrt(21.21 * 21.21 + 2 * H.G * contact.shuttle.y))) / H.G;
  expect(travelled).toBeLessThan(0.5 * noDragRange);
});

test("clear speed and angle", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  const { velocity, before } = await contactShot(page, "KeyZ");
  expect(before.shuttle.y).toBeGreaterThanOrEqual(0.3);
  expectShot(velocity, "clear");
  expect(velocity.vx).toBeGreaterThan(0);
});

test("drop speed and angle", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  const { velocity } = await contactShot(page, "KeyX");
  expectShot(velocity, "drop");
});

test("smash speed and angle", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  const { velocity, before } = await contactShot(page, "KeyC");
  // GAME.md section 6: a smash needs contact at y >= 2.0.
  expect(before.shuttle.y).toBeGreaterThanOrEqual(2.0);
  expectShot(velocity, "smash");
  expect(velocity.vx).toBeGreaterThan(0);
});

test("smash is faster than a clear", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  const clear = await contactShot(page, "KeyZ");
  const smash = await contactShot(page, "KeyC");

  expect(smash.velocity.vx).toBeGreaterThan(clear.velocity.vx);
  expect(smash.velocity.vy).toBeLessThan(0);
});

test("a low smash is played as a clear", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  const { velocity, before } = await contactShot(page, "KeyC", {
    x: -3.5,
    y: 1.5,
    vx: 0,
    vy: 0,
    by: "cpu",
  });
  expect(before.shuttle.y).toBeLessThan(2.0);
  expectShot(velocity, "clear");
});

test("reach limit: 1.2 m away cannot hit", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);
  // The player stands at -3.5; a shuttle at -2.3 is 1.2 m away, past the
  // 0.8 m reach (GAME.md section 7).
  await H.launch(page, { x: -2.3, y: 3, vx: 0, vy: 0, by: "cpu" });
  await H.press(page, "KeyZ");

  const landed = await H.stepUntil(page, (s) => s.lastCall !== null, {
    maxTicks: 300,
    label: "landing",
  });
  expect(landed.lastHitter).toBe("cpu");
  expect(landed.lastCall.call).toBe("in");
  expect(landed.lastCall.x).toBeCloseTo(-2.3, 6);
  expect(landed.lastCall.winner).toBe("cpu");
});

test("swing window: a swing 0.4 s before reach expires", async ({ page }) => {
  await H.open(page);
  await H.startGame(page, "easy");
  // Reachable after ~0.49 s; the 0.25 s swing expires first (GAME.md section 7).
  await H.launch(page, { x: -3.5, y: 4, vx: 0, vy: 0, by: "cpu" });
  await H.press(page, "KeyZ");
  const landed = await H.stepUntil(page, (s) => s.lastCall !== null, {
    maxTicks: 200,
    label: "landing",
  });
  expect(landed.lastHitter).toBe("cpu");
  expect(landed.lastCall.call).toBe("in");
  expect(landed.lastCall.winner).toBe("cpu");
});

test("swing window: a swing 0.1 s before reach hits", async ({ page }) => {
  await H.open(page);
  await H.startGame(page, "easy");
  await H.launch(page, { x: -3.5, y: 4, vx: 0, vy: 0, by: "cpu" });
  const near = await H.stepUntil(page, (s) => s.shuttle.y <= 3.28, {
    maxTicks: 120,
    label: "shuttle near the reach band",
  });
  expect(near.shuttle.y).toBeGreaterThan(2.9);
  await H.press(page, "KeyZ");
  const hit = await H.stepUntil(page, (s) => s.lastHitter === "player", {
    maxTicks: 40,
    label: "swing hit",
  });
  expect(hit.lastHitter).toBe("player");
});
