import { test, expect } from "@playwright/test";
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

  // Port 0: the OS picks a free port, so parallel worktrees never collide.
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${server.address().port}/`;
});

test.afterAll(async () => {
  if (!server) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error: Error | undefined) => (error ? reject(error) : resolve())),
  );
});

test("the game boots to the menu", async ({ page }) => {
  await page.goto(baseURL);

  await expect
    .poll(() => page.evaluate(() => (window as any).__game !== undefined), {
      message: "window.__game must exist as soon as the page script has run (GAME.md, section 15)",
      timeout: 5_000,
    })
    .toBe(true);

  const screen = await page.evaluate(() => (window as any).__game.state().screen);
  expect(screen, 'window.__game.state().screen must be "menu" before the game starts').toBe("menu");
});
