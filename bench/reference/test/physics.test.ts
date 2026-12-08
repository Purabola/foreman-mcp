// GAME.md sections 5 and 6: the integrator, the shot table and the worked
// landing examples. The table's numbers are reproduced with the exact launch
// speeds of the shot table (section 6) to within 0.01 m.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DRAG,
  GRAVITY,
  INTERCEPT_HEIGHT,
  TICKS_PER_SECOND,
  DT,
  integrate,
  shotVelocity,
  simulateFlight,
  type ShotKind,
} from "../src/physics.ts";

interface TableRow {
  shot: ShotKind;
  x: number;
  y: number;
  netHeight: number;
  landing: number;
}

// Section 6, "Example landings".
const TABLE: TableRow[] = [
  { shot: "clear", x: -5, y: 2.9, netHeight: 6.88, landing: 4.17 },
  { shot: "clear", x: -3, y: 1.0, netHeight: 3.78, landing: 5.89 },
  { shot: "drop", x: -3, y: 2.0, netHeight: 2.27, landing: 1.83 },
  { shot: "smash", x: -3, y: 2.9, netHeight: 2.49, landing: 5.21 },
  { shot: "serve", x: -3.2, y: 1.0, netHeight: 3.86, landing: 5.16 },
];

for (const row of TABLE) {
  test(`the ${row.shot} from (${row.x}, ${row.y}) matches the landing table`, () => {
    const velocity = shotVelocity(row.shot, 1);
    const flight = simulateFlight(
      { x: row.x, y: row.y, vx: velocity.vx, vy: velocity.vy },
      { serve: row.shot === "serve", mode: "singles", lastHitter: "player" },
    );
    assert.equal(flight.call, "in");
    assert.ok(flight.crossingY !== null, "the path must cross the net");
    assert.ok(
      Math.abs((flight.crossingY as number) - row.netHeight) <= 0.01,
      `net height ${flight.crossingY} should be ${row.netHeight}`,
    );
    assert.ok(flight.landingX !== null);
    assert.ok(
      Math.abs((flight.landingX as number) - row.landing) <= 0.01,
      `landing ${flight.landingX} should be ${row.landing}`,
    );
  });
}

test("the shot table launch speeds are the rounded ones in GAME.md", () => {
  const expected: Array<[ShotKind, number, number]> = [
    ["serve", 18.38, 18.38],
    ["clear", 21.21, 21.21],
    ["drop", 8.16, 3.8],
    ["smash", 29.84, -3.14],
  ];
  for (const [shot, vx, vy] of expected) {
    const velocity = shotVelocity(shot, 1);
    assert.ok(Math.abs(velocity.vx - vx) < 0.006, `${shot} vx`);
    assert.ok(Math.abs(velocity.vy - vy) < 0.006, `${shot} vy`);
  }
});

test("the terminal speed is sqrt(g / k)", () => {
  const body = { x: 0, y: 100, vx: 0, vy: 0 };
  for (let i = 0; i < TICKS_PER_SECOND * 20; i++) integrate(body);
  const speed = Math.sqrt(body.vx * body.vx + body.vy * body.vy);
  assert.ok(Math.abs(speed - Math.sqrt(GRAVITY / DRAG)) < 0.02, `terminal speed ${speed}`);
  assert.ok(Math.abs(speed - 6.83) < 0.01);
});

test("drag slows a fast shuttle hard while gravity keeps pulling down", () => {
  const body = { x: 0, y: 3, vx: 30, vy: 30 };
  const speedBefore = Math.sqrt(body.vx * body.vx + body.vy * body.vy);
  integrate(body, DT);
  const speedAfter = Math.sqrt(body.vx * body.vx + body.vy * body.vy);
  assert.ok(speedAfter < speedBefore, "quadratic drag must take speed away");
  assert.ok(body.vy < 30, "gravity plus drag must reduce vy");
});

test("a flight that starts below the intercept height has no intercept", () => {
  // Launched on the CPU half by the player, below 1.5 m, moving away from the
  // net: it only ever descends.
  const flight = simulateFlight(
    { x: 1, y: 1.0, vx: 5, vy: 0 },
    { serve: false, mode: "singles", lastHitter: "player" },
  );
  assert.equal(flight.interceptX, null, "there is no downward crossing of 1.5 m");
  assert.equal(flight.call, "in");
  assert.ok(flight.landingX !== null && flight.landingX > 0);
});

test("the intercept is where the path first descends through 1.5 m", () => {
  const velocity = shotVelocity("clear", 1);
  const flight = simulateFlight(
    { x: -3, y: 1.0, vx: velocity.vx, vy: velocity.vy },
    { serve: false, mode: "singles", lastHitter: "player" },
  );
  assert.ok(flight.interceptX !== null);
  // Walk the same path with the integrator and interpolate the first downward
  // crossing of 1.5 m independently of simulateFlight.
  const body = { x: -3, y: 1.0, vx: velocity.vx, vy: velocity.vy };
  let crossing: number | null = null;
  for (let i = 0; i < 3000; i++) {
    const prevX = body.x;
    const prevY = body.y;
    integrate(body);
    if (body.vy < 0 && prevY >= INTERCEPT_HEIGHT && body.y < INTERCEPT_HEIGHT) {
      crossing = prevX + ((INTERCEPT_HEIGHT - prevY) / (body.y - prevY)) * (body.x - prevX);
      break;
    }
  }
  assert.ok(crossing !== null);
  assert.ok(Math.abs((crossing as number) - (flight.interceptX as number)) < 1e-9);
  assert.ok((flight.interceptX as number) > 0);
});
