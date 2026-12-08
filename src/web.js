#!/usr/bin/env node
// `foreman web` — build the dashboard when it is stale, serve it, open a tab.
//
// The dashboard server is web/server/index.ts, run directly by Node (type
// stripping). This launcher only builds what is stale, starts that server in
// the foreground and opens http://127.0.0.1:<port>/ in the default browser.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "web");
const DIST_INDEX = path.join(WEB, "dist", "index.html");
const SERVER = path.join(WEB, "server", "index.ts");
const DEFAULT_PORT = 4319;

const log = (msg) => console.log(`foreman web: ${msg}`);

// ── options ──

const noOpen = process.argv.slice(2).includes("--no-open");

function portFromEnv() {
  const raw = process.env.PORT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid PORT "${raw}"`);
  return port;
}

// ── is the app already built? ──

// Newest mtime of a file at or under `target` (a file counts as itself).
function newestMtime(target) {
  let stats;
  try {
    stats = fs.statSync(target);
  } catch {
    return 0;
  }
  if (stats.isFile()) return stats.mtimeMs;
  if (!stats.isDirectory()) return 0;
  let newest = 0;
  let entries;
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    newest = Math.max(newest, newestMtime(path.join(target, entry.name)));
  }
  return newest;
}

// web/dist is stale when it is missing or older than any app source file.
function needsBuild() {
  if (!fs.existsSync(DIST_INDEX)) return true;
  const builtAt = newestMtime(DIST_INDEX);
  return (
    newestMtime(path.join(WEB, "app")) > builtAt ||
    newestMtime(path.join(WEB, "shared")) > builtAt ||
    newestMtime(path.join(WEB, "index.html")) > builtAt
  );
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (exit ${String(result.status)})`);
}

function build() {
  if (!fs.existsSync(path.join(WEB, "node_modules"))) {
    log("installing the web app's dependencies (npm install)");
    run("npm", ["install"], WEB);
  }
  log("building the app (npx vite build)");
  run("npx", ["vite", "build"], WEB);
  log("built web/dist");
}

// ── the running server ──

async function isServing(url) {
  try {
    const response = await fetch(`${url}api/snapshot`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return false;
    const body = await response.json();
    return typeof body === "object" && body !== null && Array.isArray(body.projects);
  } catch {
    return false;
  }
}

function openBrowser(url) {
  if (noOpen) return;
  const result = spawnSync("open", [url], { stdio: "ignore" });
  if (result.error || result.status !== 0) log(`could not open a browser; open ${url} yourself`);
}

async function main() {
  const port = portFromEnv();
  const url = `http://127.0.0.1:${port}/`;

  // A dashboard already on this port is the best answer: never start a second.
  if (await isServing(url)) {
    log(`already running at ${url}`);
    openBrowser(url);
    return;
  }

  if (needsBuild()) build();
  else log("app is up to date");

  log(`starting the server on ${url}`);
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, PORT: String(port) },
  });
  child.on("error", (error) => {
    console.error(`foreman web: could not start the server: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (child.exitCode === null) child.kill(signal);
    });
  }

  // Open the tab once the server answers, not before: a 10 s cap, then give up
  // opening and leave the server running in the foreground.
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await isServing(url)) {
      openBrowser(url);
      return;
    }
    if (child.exitCode !== null) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  log(`no answer from ${url} yet; not opening a browser`);
}

main().catch((error) => {
  console.error(`foreman web: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
