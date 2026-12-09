// Shared helpers for the hidden Shuttle checks.
//
// Everything here drives the build only through window.__game (GAME.md
// section 15), never through the DOM or internal modules. The integrator
// reimplementation follows GAME.md section 5 exactly, so tests can compute
// the expected flight of any launch.

export const TICK_MS = 1000 / 120; // GAME.md section 4: dt = 1/120 s
export const DT = 1 / 120;
export const G = 9.81; // GAME.md section 5
export const K = 0.21; // GAME.md section 5
export const NET_HEIGHT = 1.524; // GAME.md section 3
export const BACK_LINE = 6.7; // GAME.md section 3
export const SHORT_SERVICE_LINE = 1.98; // GAME.md section 3
export const LINE_TOLERANCE = 1e-9; // GAME.md section 10

// Launch velocities from the GAME.md section 6 table (rounded as printed).
export const SHOT_VELOCITY = {
  serve: { vx: 18.38, vy: 18.38 },
  clear: { vx: 21.21, vy: 21.21 },
  drop: { vx: 8.16, vy: 3.8 },
  smash: { vx: 29.84, vy: -3.14 },
};

export const SHOT_TABLE = {
  serve: { speed: 26, angle: 45 },
  clear: { speed: 30, angle: 45 },
  drop: { speed: 9, angle: 25 },
  smash: { speed: 30, angle: -6 },
};

// Opens the page, waits for the test hook, and collects console and page
// errors on the page object. Returns the (live) error array.
export async function open(page) {
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message ? error.message : String(error)));

  await page.goto("/");
  await page.waitForFunction(
    () => typeof window.__game === "object" && window.__game !== null && typeof window.__game.state === "function",
    undefined,
    { timeout: 5000 },
  );
  return errors;
}

export async function state(page) {
  return page.evaluate(() => window.__game.state());
}

export async function stateJson(page) {
  return page.evaluate(() => JSON.stringify(window.__game.state()));
}

export async function press(page, code) {
  await page.evaluate((key) => window.__game.press(key), code);
}

export async function release(page, code) {
  await page.evaluate((key) => window.__game.release(key), code);
}

export async function step(page, ms) {
  await page.evaluate((amount) => window.__game.step(amount), ms);
}

// One round trip for "step then read state", which keeps tick loops cheap.
export async function stepState(page, ms) {
  return page.evaluate((amount) => {
    window.__game.step(amount);
    return window.__game.state();
  }, ms);
}

export async function launch(page, options) {
  await page.evaluate((opts) => window.__game.launch(opts), options);
}

// Starts a game at the requested difficulty. Manual mode is enabled first so
// no real time passes before the game starts (GAME.md section 15).
export async function startGame(page, difficulty = "normal") {
  const order = ["easy", "normal", "hard"];
  const target = order.indexOf(difficulty);
  if (target < 0) throw new Error(`unknown difficulty ${difficulty}`);

  await page.evaluate(() => window.__game.manual(true));

  // ArrowUp clamps at easy, so three presses always reach the top of the list.
  for (let i = 0; i < 3; i++) await press(page, "ArrowUp");
  for (let i = 0; i < target; i++) await press(page, "ArrowDown");

  const menu = await state(page);
  if (menu.screen !== "menu") throw new Error(`startGame expects the menu, got ${menu.screen}`);
  if (menu.difficulty !== difficulty) {
    throw new Error(`difficulty did not change to ${difficulty} (got ${menu.difficulty})`);
  }

  await press(page, "Enter");
  const started = await state(page);
  if (started.screen !== "playing") throw new Error(`Enter did not start the game (screen ${started.screen})`);
  return started;
}

// Steps tick by tick until predicate(state) is true. `ms` can be raised for
// loops where tick precision is not needed.
export async function stepUntil(page, predicate, { maxTicks = 1200, ms = TICK_MS, label = "condition" } = {}) {
  let snapshot = await state(page);
  for (let i = 0; i < maxTicks; i++) {
    if (predicate(snapshot)) return snapshot;
    snapshot = await stepState(page, ms);
  }
  if (predicate(snapshot)) return snapshot;
  throw new Error(`timed out after ${maxTicks} steps waiting for ${label}: ${JSON.stringify(snapshot)}`);
}

export async function waitPhase(page, phase, maxMs = 3000) {
  return stepUntil(page, (s) => s.phase === phase, {
    maxTicks: Math.ceil(maxMs / TICK_MS),
    label: `phase "${phase}"`,
  });
}

// Steps until the point that just ended has produced the next serve phase
// (or the game-over screen). The fall of the shuttle plus the 1.0 s point
// phase can need a few ticks more than 1100 ms, so waiting is safer than a
// fixed step.
export async function waitNextServe(page, maxTicks = 400) {
  return stepUntil(page, (s) => s.phase === "serve" || s.screen === "over", {
    maxTicks,
    label: "next serve phase",
  });
}

// Ends the current rally in favour of `side` without relying on the CPU.
// A shuttle dropped onto the last hitter's own half is a "net" call, and the
// receiver wins (GAME.md section 10b). Waits for the next serve phase.
export async function pointTo(page, side) {
  if (side === "player") {
    await launch(page, { x: 3, y: 0.2, vx: 0, vy: -1, by: "cpu" });
  } else {
    await launch(page, { x: -3, y: 0.2, vx: 0, vy: -1, by: "player" });
  }
  await waitNextServe(page);
}

// One integrator tick of GAME.md section 5 (semi-implicit Euler).
export function tickShuttle(x, y, vx, vy) {
  const s = Math.sqrt(vx * vx + vy * vy);
  vx += -K * s * vx * DT;
  vy += (-G - K * s * vy) * DT;
  x += vx * DT;
  y += vy * DT;
  return { x, y, vx, vy };
}

// Runs the section 5 integrator for a whole number of ticks.
export function advance(x, y, vx, vy, ticks) {
  for (let i = 0; i < ticks; i++) {
    const next = tickShuttle(x, y, vx, vy);
    x = next.x;
    y = next.y;
    vx = next.vx;
    vy = next.vy;
  }
  return { x, y, vx, vy };
}

// Section 10 line calls: net check first, then the floor. Returns the call,
// the landing point and the interpolated net height (null when the path does
// not cross x = 0).
export function predict(x, y, vx, vy, { maxTicks = 4000 } = {}) {
  let netY = null;
  let netTicks = null;
  for (let i = 0; i < maxTicks; i++) {
    const px = x;
    const py = y;
    const s = Math.sqrt(vx * vx + vy * vy);
    vx += -K * s * vx * DT;
    vy += (-G - K * s * vy) * DT;
    x += vx * DT;
    y += vy * DT;

    if (px * x < 0) {
      const f = px / (px - x);
      const crossingY = py + (y - py) * f;
      if (netY === null) {
        netY = crossingY;
        netTicks = i + 1;
      }
      // A net call only when the crossing height is at or below the net top.
      if (crossingY <= NET_HEIGHT + LINE_TOLERANCE) {
        return { call: "net", x: 0, y: crossingY, netY: crossingY, netTicks, ticks: i + 1 };
      }
    }

    if (y <= 0) {
      const f = py / (py - y);
      const landingX = px + (x - px) * f;
      return { call: null, x: landingX, y: 0, netY, netTicks, ticks: i + 1 };
    }
  }
  return { call: null, x, y, netY, netTicks, ticks: maxTicks, timeout: true };
}

// Applies the section 10b landing rules on top of a predicted landing x.
export function callForLanding(landingX, { by, serve = false, doubles = false } = {}) {
  const ownHalf = by === "cpu" ? landingX > 0 : landingX < 0;
  if (ownHalf) return "net";
  if (Math.abs(landingX) - BACK_LINE > LINE_TOLERANCE) return "out";
  if (doubles && serve && Math.abs(landingX) - 5.94 > LINE_TOLERANCE) return "out";
  if (serve && SHORT_SERVICE_LINE - Math.abs(landingX) > LINE_TOLERANCE) return "short";
  return "in";
}

// Reverses exactly one semi-implicit Euler tick, to recover the velocity a
// shot had at the contact point from the state one tick later. Used because
// the hit happens in step 3 and the same tick integrates in step 4
// (GAME.md section 18).
export function undoOneTick(vx, vy) {
  let sx = vx;
  let sy = vy;
  for (let i = 0; i < 24; i++) {
    const a = 1 - K * Math.sqrt(sx * sx + sy * sy) * DT;
    sx = vx / a;
    sy = (vy + G * DT) / a;
  }
  return { vx: sx, vy: sy };
}

export function speedOf(vx, vy) {
  return Math.sqrt(vx * vx + vy * vy);
}

export function angleOf(vx, vy) {
  return (Math.atan2(vy, vx) * 180) / Math.PI;
}

// Moves the player to the right clamp (-0.2, GAME.md section 8) using the
// held key, then releases it.
export async function playerToRightClamp(page) {
  await press(page, "ArrowRight");
  await step(page, 800);
  await release(page, "ArrowRight");
  const s = await state(page);
  if (Math.abs(s.player.x - -0.2) > 0.05) {
    throw new Error(`player did not reach the right clamp (x = ${s.player.x})`);
  }
  return s;
}

// Renders the canvas into a fresh 2d canvas and samples it. Works for a 2d
// source canvas and for canvases whose content can be drawn (drawImage).
export async function sampleCanvas(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas#court");
    if (!canvas) throw new Error("canvas#court is missing");

    const scratch = document.createElement("canvas");
    scratch.width = canvas.width;
    scratch.height = canvas.height;
    const context = scratch.getContext("2d");
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, scratch.width, scratch.height);

    const counts = new Map();
    let hash = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const quantised = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      counts.set(quantised, (counts.get(quantised) ?? 0) + 1);
      hash = (hash * 31 + ((r << 16) | (g << 8) | b)) | 0;
    }

    let top = 0;
    for (const count of counts.values()) if (count > top) top = count;

    return {
      total: data.length / 4,
      distinct: counts.size,
      topShare: top / (data.length / 4),
      hash,
    };
  });
}
