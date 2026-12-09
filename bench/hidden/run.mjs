#!/usr/bin/env node
// Hidden-suite runner.
//
//   node run.mjs --dist <dir containing index.html> --out <file.json>
//                [--stretch] [--grep <regex>]
//
// Serves the build on 127.0.0.1 port 0, runs the Playwright specs with the
// JSON reporter and writes the common hidden.json. Exits 0 even when tests
// fail; non-zero only when the suite cannot run at all.

import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SUITE_DIR = dirname(fileURLToPath(import.meta.url));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const USAGE =
  "usage: node run.mjs --dist <dir> --out <file.json> [--stretch] [--grep <regex>]";

function parseArgs(argv) {
  const args = { dist: null, out: null, stretch: false, grep: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dist" || arg === "--out" || arg === "--grep") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}\n${USAGE}`);
      if (arg === "--dist") args.dist = value;
      else if (arg === "--out") args.out = value;
      else args.grep = value;
    } else if (arg === "--stretch") {
      args.stretch = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  if (!args.dist) throw new Error(`--dist is required\n${USAGE}`);
  if (!args.out) throw new Error(`--out is required\n${USAGE}`);
  return args;
}

export function startStaticServer(distDir) {
  const root = resolve(distDir);
  const server = createServer((request, response) => {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      response.end("method not allowed");
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("bad request");
      return;
    }

    if (pathname === "/favicon.ico") {
      // Browsers request this on their own. Answering 204 avoids a console
      // error that has nothing to do with the build. A real favicon in the
      // dist is still caught by the no-assets check.
      response.writeHead(204);
      response.end();
      return;
    }

    if (pathname.endsWith("/")) pathname += "index.html";
    const filePath = normalize(join(root, pathname));
    if (filePath !== root && !filePath.startsWith(root + sep)) {
      response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      response.end("forbidden");
      return;
    }

    serveFile(filePath, response, method);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${address.port}/` });
    });
  });
}

async function serveFile(filePath, response, method) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });

    const body = method === "HEAD" ? null : createReadStream(filePath);
    response.writeHead(200, {
      "content-type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(info.size),
      "cache-control": "no-store",
    });
    if (body) body.pipe(response);
    else response.end();
  } catch (error) {
    const code = error && error.code;
    if (code === "ENOENT" || code === "EISDIR") {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
      return;
    }
    response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    response.end("internal error");
  }
}

function slugify(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function statusFromResults(results) {
  const statuses = (results ?? []).map((result) => result.status);
  if (statuses.includes("failed") || statuses.includes("timedOut") || statuses.includes("interrupted")) {
    return "failed";
  }
  if (statuses.includes("passed")) return "passed";
  if (statuses.includes("skipped")) return "skipped";
  return "failed";
}

// Converts the Playwright JSON reporter output into hidden.json.
export function toHidden(report, { stretch = false, durationMs = 0 } = {}) {
  const tests = [];
  const usedIds = new Set();

  const visit = (suite) => {
    const file = suite.file ?? "";
    const fileBase = file.split(/[\\/]/).pop().replace(/\.spec\.mjs$/, "");
    for (const spec of suite.specs ?? []) {
      const specFile = spec.file ?? file;
      const base = specFile.split(/[\\/]/).pop().replace(/\.spec\.mjs$/, "") || fileBase;
      let id = `${base}-${slugify(spec.title)}`;
      let suffix = 2;
      while (usedIds.has(id)) id = `${base}-${slugify(spec.title)}-${suffix++}`;
      usedIds.add(id);

      const results = (spec.tests ?? []).flatMap((test) => test.results ?? []);
      const status = statusFromResults(results);
      const failure = (spec.tests ?? [])
        .flatMap((test) => test.results ?? [])
        .find((result) => result.error && result.error.message);
      const duration = results.reduce((sum, result) => sum + (result.duration ?? 0), 0);

      tests.push({
        id,
        title: spec.title,
        status,
        durationMs: Math.round(duration),
        error: status === "failed" ? failure?.error?.message ?? "test failed without a message" : null,
      });
    }
    for (const child of suite.suites ?? []) visit(child);
  };

  for (const suite of report.suites ?? []) visit(suite);

  const passed = tests.filter((test) => test.status === "passed").length;
  const failed = tests.filter((test) => test.status === "failed").length;
  const skipped = tests.filter((test) => test.status === "skipped").length;
  const counted = tests.length - skipped;

  return {
    total: tests.length,
    passed,
    failed,
    skipped,
    passRate: counted > 0 ? passed / counted : 0,
    durationMs: Math.round(durationMs),
    stretch,
    tests,
  };
}

function runPlaywright({ suiteDir, baseUrl, distDir, stretch, grep }) {
  const cli = join(suiteDir, "node_modules", "@playwright", "test", "cli.js");
  const args = [
    cli,
    "test",
    "--config",
    "playwright.config.mjs",
    "--reporter",
    "json",
    "--pass-with-no-tests",
  ];
  if (grep) args.push("--grep", grep);

  const env = {
    ...process.env,
    BENCH_BASE_URL: baseUrl,
    BENCH_DIST: resolve(distDir),
    BENCH_STRETCH: stretch ? "1" : "0",
    FORCE_COLOR: "0",
  };

  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, {
      cwd: suiteDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${error.message}` }));
    child.on("close", (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

function parseReport(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(stdout.slice(start, end + 1));
    throw new Error("Playwright did not produce JSON output");
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const distDir = resolve(args.dist);
  const outFile = isAbsolute(args.out) ? args.out : resolve(args.out);

  const indexFile = join(distDir, "index.html");
  await readFile(indexFile).catch(() => {
    throw new Error(`--dist ${distDir} does not contain an index.html`);
  });

  const suiteDir = SUITE_DIR;
  const cli = join(suiteDir, "node_modules", "@playwright", "test", "cli.js");
  await readFile(cli).catch(() => {
    throw new Error(`@playwright/test is not installed in ${suiteDir} (run install.mjs or npm ci)`);
  });

  const { server, baseUrl } = await startStaticServer(distDir);
  let result;
  const startedAt = Date.now();
  try {
    result = await runPlaywright({ suiteDir, baseUrl, distDir, stretch: args.stretch, grep: args.grep });
  } finally {
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  }
  const durationMs = Date.now() - startedAt;

  if (result.stderr.trim()) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);

  let report;
  try {
    report = parseReport(result.stdout);
  } catch (error) {
    process.stderr.write(`run.mjs: could not read the Playwright report (exit ${result.code}): ${error.message}\n`);
    process.stderr.write(result.stdout.slice(0, 4000));
    process.exitCode = 1;
    return;
  }

  if (report.errors && report.errors.length > 0) {
    for (const error of report.errors) process.stderr.write(`run.mjs: suite error: ${error.message ?? error}\n`);
  }

  const hidden = toHidden(report, { stretch: args.stretch, durationMs });
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, `${JSON.stringify(hidden, null, 2)}\n`);

  const rate = (hidden.passRate * 100).toFixed(1);
  process.stderr.write(
    `run.mjs: ${hidden.passed} passed, ${hidden.failed} failed, ${hidden.skipped} skipped ` +
      `(${rate}% of ${hidden.total - hidden.skipped}) in ${(durationMs / 1000).toFixed(1)}s -> ${outFile}\n`,
  );

  // Test failures are data, not a runner failure (see the task contract).
  process.exitCode = 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`run.mjs: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  });
}
