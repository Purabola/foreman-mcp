// Check 34: the named sounds.
// Source: GAME.md sections 17 (sound) and 9 (serving), 6 (shots), 11 (flow).

import { test, expect } from "@playwright/test";
import * as H from "./helpers.mjs";

test("sounds: crowd on Enter, hit, thud, smash", async ({ page }) => {
  await H.open(page);
  // startGame presses Enter; GAME.md section 17 says that plays the crowd.
  await H.startGame(page);

  let state = await H.state(page);
  expect(state.audio.lastSound).toBe("crowd");
  const afterCrowd = state.audio.created;

  // A serve plays "hit" and must create AudioNodes (counted even while the
  // AudioContext is suspended in headless Chrome).
  await H.press(page, "Space");
  state = await H.state(page);
  expect(state.audio.lastSound).toBe("hit");
  expect(state.audio.created).toBeGreaterThan(afterCrowd);

  // A landing on the CPU half is "in" and plays "thud".
  const beforeThud = state.audio.created;
  await H.launch(page, { x: 3, y: 0.2, vx: 0, vy: -1, by: "player" });
  state = await H.stepUntil(page, (s) => s.lastCall !== null, { maxTicks: 120, label: "landing" });
  expect(state.lastCall.call).toBe("in");
  expect(state.audio.lastSound).toBe("thud");
  expect(state.audio.created).toBeGreaterThan(beforeThud);

  // Next serve phase, then a smash at contact height 2.9 m (>= 2.0).
  await H.waitNextServe(page);
  await H.launch(page, { x: -3.5, y: 2.9, vx: 0, vy: 0, by: "cpu" });
  await H.press(page, "KeyC");
  const beforeSmash = (await H.state(page)).audio.created;
  state = await H.stepState(page, H.TICK_MS);
  expect(state.lastHitter).toBe("player");
  expect(state.audio.lastSound).toBe("smash");
  expect(state.audio.created).toBeGreaterThan(beforeSmash);
});
