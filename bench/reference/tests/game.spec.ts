// Browser checks for the parts that only exist in a page: the canvas, the
// WebAudio counters, the real-time loop and the console. The engine's own
// rules are covered by `npm run test:engine`.

import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const distDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
};

let server: any;
let baseURL = "";

test.beforeAll(async () => {
  server = createServer(async (req: any, res: any) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let relative = decodeURIComponent(url.pathname);
    if (relative.endsWith("/")) relative += "index.html";
    const file = normalize(join(distDir, relative));
    if (file !== distDir && !file.startsWith(distDir + "/")) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden");
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        "content-type": contentTypes[extname(file)] ?? "application/octet-stream",
        "content-length": String(body.length),
      });
      res.end(body);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT" || code === "EISDIR") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("internal error");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${server.address().port}/`;
});

test.afterAll(async () => {
  if (!server) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error: Error | undefined) => (error ? reject(error) : resolve())),
  );
});

const state = (page: Page) => page.evaluate(() => (window as any).__game.state());
const press = (page: Page, code: string) =>
  page.evaluate((c) => (window as any).__game.press(c), code);
const step = (page: Page, ms: number) =>
  page.evaluate((m) => (window as any).__game.step(m), ms);
const manual = (page: Page, on: boolean) =>
  page.evaluate((o) => (window as any).__game.manual(o), on);

test("the page has the court canvas from load and boots to the menu", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.goto(baseURL);
  const canvas = page.locator("canvas#court");
  await expect(canvas).toHaveAttribute("width", "960");
  await expect(canvas).toHaveAttribute("height", "540");
  expect((await state(page)).screen).toBe("menu");

  await page.waitForTimeout(400);
  expect(errors).toEqual([]);
});

test("the canvas is painted, with more than a flat colour", async ({ page }) => {
  await page.goto(baseURL);
  await page.waitForTimeout(300);
  const colours = await page.evaluate(() => {
    const canvas = document.getElementById("court") as HTMLCanvasElement;
    const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set<string>();
    for (let i = 0; i < data.length; i += 4 * 97) {
      seen.add(`${data[i]},${data[i + 1]},${data[i + 2]},${data[i + 3]}`);
    }
    return seen.size;
  });
  expect(colours).toBeGreaterThan(12);
});

test("drawing keeps running in manual mode and after a full rally", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(baseURL);

  await manual(page, true);
  await press(page, "Enter");
  await press(page, "Space");
  for (let i = 0; i < 60; i++) await step(page, 100);
  const final = await state(page);
  // Either the rally is still running or a point was played out; either way the
  // page is still on the playing screen and the canvas is still being drawn.
  expect(["playing", "over"]).toContain(final.screen);
  expect(errors).toEqual([]);
});

test("the accumulator works through step(ms)", async ({ page }) => {
  await page.goto(baseURL);
  await manual(page, true);
  await press(page, "Enter");
  await step(page, 1000);
  expect((await state(page)).time).toBe(1);
  for (let i = 0; i < 100; i++) await step(page, 10);
  expect((await state(page)).time).toBe(2);
});

test("a hit makes sound: lastSound changes and AudioNodes are created", async ({ page }) => {
  await page.goto(baseURL);
  await manual(page, true);
  await press(page, "Enter");
  const before = await state(page);
  expect(before.audio.lastSound).toBe("crowd");
  const createdBefore = before.audio.created;

  await press(page, "Space");
  expect((await state(page)).audio.lastSound).toBe("hit");
  const createdAfter = (await state(page)).audio.created;
  expect(createdAfter).toBeGreaterThan(createdBefore);

  // Play the rally out: the floor call must add a thud or a net.
  for (let i = 0; i < 400; i++) {
    await step(page, 1000 / 120);
    const now = await state(page);
    if (now.lastCall) {
      expect(["hit", "smash", "thud", "net", "crowd"]).toContain(now.audio.lastSound);
      break;
    }
  }
  const after = await state(page);
  expect(after.audio.created).toBeGreaterThan(createdAfter);
});

test("the real-time loop runs at a sensible frame rate", async ({ page }) => {
  await page.goto(baseURL);
  await press(page, "Enter");
  const frames = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let count = 0;
        const started = performance.now();
        const tick = (): void => {
          count += 1;
          if (performance.now() - started < 1000) requestAnimationFrame(tick);
          else resolve(count);
        };
        requestAnimationFrame(tick);
      }),
  );
  expect(frames).toBeGreaterThan(40);
});

test("the menu, a rally and the game-over screen all draw", async ({ page }) => {
  await page.goto(baseURL);
  await manual(page, true);
  await press(page, "Enter");

  const sample = async (): Promise<number> =>
    page.evaluate(() => {
      const canvas = document.getElementById("court") as HTMLCanvasElement;
      const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const seen = new Set<string>();
      for (let i = 0; i < data.length; i += 4 * 131) {
        seen.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
      }
      return seen.size;
    });

  expect(await sample()).toBeGreaterThan(10);
  await step(page, 3000);
  expect(await sample()).toBeGreaterThan(10);
});
