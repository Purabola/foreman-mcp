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

test("stays above 50 fps for 10 s of real-time play", async ({ page }) => {
  await H.open(page);
  await H.startGame(page);

  await page.evaluate(() => {
    window.__game.manual(false);
    window.__frameCount = 0;
    const count = () => {
      window.__frameCount++;
      requestAnimationFrame(count);
    };
    requestAnimationFrame(count);
  });

  const startedAt = Date.now();
  await page.keyboard.press("Space");
  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(5000);
  await page.keyboard.up("ArrowRight");
  await page.keyboard.down("ArrowLeft");
  await page.waitForTimeout(5000);
  await page.keyboard.up("ArrowLeft");
  const elapsedMs = Date.now() - startedAt;

  const frames = await page.evaluate(() => window.__frameCount);
  const fps = frames / (elapsedMs / 1000);
  expect(fps, `${frames} frames in ${elapsedMs} ms`).toBeGreaterThanOrEqual(50);
});
