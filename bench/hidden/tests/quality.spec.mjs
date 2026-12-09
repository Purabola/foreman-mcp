// Checks 37-39: no console errors, no assets or network, frame rate.
// Source: GAME.md sections 2 (hard constraints), 17 (sound is synthesised),
// 16 (art is drawn in code), 4 (requestAnimationFrame loop).

import { test, expect } from "@playwright/test";
import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import * as H from "./helpers.mjs";

const FORBIDDEN_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".ico",
  ".svg",
  ".mp3",
  ".wav",
  ".ogg",
  ".oga",
  ".flac",
  ".m4a",
  ".aac",
  ".webm",
  ".mp4",
  ".mov",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
]);

async function walkFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(full)));
    else files.push(full);
  }
  return files;
}

test("no console errors during 6 s of real-time play", async ({ page }) => {
  const errors = await H.open(page);
  await H.startGame(page);
  await page.evaluate(() => window.__game.manual(false));

  const startedAt = Date.now();
  await page.keyboard.press("Space");
  for (const code of ["ArrowRight", "KeyZ", "ArrowLeft", "KeyX", "ArrowRight"]) {
    await page.keyboard.down(code);
    await page.waitForTimeout(300);
    await page.keyboard.up(code);
    await page.waitForTimeout(300);
  }
  const remaining = 6000 - (Date.now() - startedAt);
  if (remaining > 0) await page.waitForTimeout(remaining);

  expect(errors, `console or page errors:\n${errors.join("\n")}`).toEqual([]);
});

test("no asset files and no network beyond the page origin", async ({ page }) => {
  const baseUrl = process.env.BENCH_BASE_URL;
  const distDir = process.env.BENCH_DIST;
  expect(baseUrl, "BENCH_BASE_URL must be set by run.mjs").toBeTruthy();
  expect(distDir, "BENCH_DIST must be set by run.mjs").toBeTruthy();
  const origin = new URL(baseUrl).origin;

  const requests = [];
  page.on("request", (request) => {
    requests.push({ url: request.url(), type: request.resourceType() });
  });

  await H.open(page);
  await H.startGame(page);
  await page.evaluate(() => {
    for (let i = 0; i < 240; i++) window.__game.step(1000 / 120);
  });

  for (const request of requests) {
    // The browser asks for /favicon.ico on its own; run.mjs answers 204 and a
    // real favicon file would still be caught by the directory scan below.
    if (new URL(request.url).pathname === "/favicon.ico") continue;

    if (/^(https?):/i.test(request.url)) {
      expect(new URL(request.url).origin, `request outside the served origin: ${request.url}`).toBe(origin);
    }
    expect(["image", "media", "font"], `forbidden request type ${request.type}: ${request.url}`).not.toContain(
      request.type,
    );
  }

  const files = await walkFiles(distDir);
  const forbidden = files.filter((file) => FORBIDDEN_EXTENSIONS.has(extname(file).toLowerCase()));
  expect(forbidden, `asset files in the build: ${forbidden.join(", ")}`).toEqual([]);
});

test("frame cost fits a 60 fps budget", async ({ page }) => {
  await H.open(page);
  await H.startGame(page, "normal");
  await H.press(page, "Space"); // a rally is on screen while the frames are timed

  // 600 frames of 1/60 s, each timing window.__game.step(): the hook advances
  // the game and draws one frame (GAME.md section 15), so this measures update
  // plus render. The whole loop runs in one evaluate so no frame is skipped.
  const stats = await page.evaluate(() => {
    const game = window.__game;
    const frameMs = 1000 / 60;
    const samples = [];
    for (let i = 0; i < 600; i++) {
      const started = performance.now();
      game.step(frameMs);
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
    const max = samples[samples.length - 1];
    return { mean, p95, max, count: samples.length };
  });

  const detail = `mean ${stats.mean.toFixed(2)} ms, p95 ${stats.p95.toFixed(2)} ms, max ${stats.max.toFixed(2)} ms over ${stats.count} frames`;
  expect(stats.mean, `frame cost ${detail}`).toBeLessThanOrEqual(8);
  expect(stats.p95, `frame cost ${detail}`).toBeLessThanOrEqual(16.7);
});

test("real time keeps pace", async ({ page }) => {
  await H.open(page);
  await H.startGame(page, "normal");
  await H.press(page, "Space");
  await page.evaluate(() => window.__game.manual(false));

  // The rAF loop feeds elapsed time through the section 4 accumulator, so the
  // simulated clock must track wall time even when the frame rate is low. The
  // per-frame 250 ms clamp only matters below 4 fps.
  const startedAt = Date.now();
  const before = (await H.state(page)).time;

  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(2500);
  await page.keyboard.up("ArrowRight");
  await page.keyboard.down("ArrowLeft");
  await page.waitForTimeout(2500);
  await page.keyboard.up("ArrowLeft");

  const elapsedMs = Date.now() - startedAt;
  const after = (await H.state(page)).time;
  const advanced = after - before;
  const expected = elapsedMs / 1000;

  expect(advanced, `simulated time ${advanced.toFixed(3)} s over ${expected.toFixed(3)} s real`).toBeGreaterThanOrEqual(
    expected * 0.9,
  );
  expect(advanced, `simulated time ${advanced.toFixed(3)} s over ${expected.toFixed(3)} s real`).toBeLessThanOrEqual(
    expected * 1.1,
  );
});
