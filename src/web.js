#!/usr/bin/env node
// `foreman web` — build the dashboard when it is stale, serve it, open a tab.
//
// The dashboard server is web/server/index.ts, run directly by Node (type
// stripping). This launcher only builds what is stale, starts that server in
// the foreground and opens http://127.0.0.1:<port>/ in the default browser.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..");
const WEB = path.join(ROOT, "web");
const DIST_INDEX = path.join(WEB, "dist", "index.html");
const SERVER = path.join(WEB, "server", "index.ts");
const DEFAULT_PORT = 4319;
const LOGIN_LABEL = "com.foreman.web";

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

// ── login item (launchd) ──

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

// The PATH launchd hands the server: node's own directory first, then the
// usual Homebrew, /usr/local and ~/.local/bin (where claude lives) spots.
function loginItemPath(nodePath, home) {
  return [
    path.dirname(nodePath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local/bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
}

// Pure: the launchd plist for the login item. No filesystem, no launchctl.
export function buildPlist(options = {}) {
  const home = options.home ?? os.homedir();
  const nodePath = options.nodePath ?? process.execPath;
  const scriptPath = options.scriptPath ?? SELF;
  const workingDirectory = options.workingDirectory ?? ROOT;
  const port = options.port ?? DEFAULT_PORT;
  const logPath = options.logPath ?? path.join(home, ".foreman", "web.log");
  const pathEnv = options.pathEnv ?? loginItemPath(nodePath, home);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(LOGIN_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(scriptPath)}</string>
    <string>--no-open</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(workingDirectory)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(home)}</string>
    <key>PORT</key>
    <string>${xmlEscape(port)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

function plistPath(home = os.homedir()) {
  return path.join(home, "Library", "LaunchAgents", `${LOGIN_LABEL}.plist`);
}

function logPath(home = os.homedir()) {
  return path.join(home, ".foreman", "web.log");
}

function launchctl(args, ignoreFailure) {
  const result = spawnSync("launchctl", args, { stdio: ignoreFailure ? "ignore" : "pipe", encoding: "utf8" });
  if (result.error) {
    if (ignoreFailure) return result;
    throw result.error;
  }
  if (result.status !== 0 && !ignoreFailure) {
    const detail = (result.stderr ?? "").trim();
    throw new Error(`launchctl ${args.join(" ")} failed (exit ${String(result.status)})${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

function domain() {
  return `gui/${process.getuid()}`;
}

function installLoginItem() {
  const home = os.homedir();
  const file = plistPath(home);
  const logFile = logPath(home);
  const port = portFromEnv();

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(
    file,
    buildPlist({ home, nodePath: process.execPath, scriptPath: SELF, workingDirectory: ROOT, port, logPath: logFile }),
  );
  log(`wrote ${file}`);

  // Replace an older registration, then register this plist. A missing or
  // stale job is normal, so its bootout failure is ignored.
  launchctl(["bootout", `${domain()}/${LOGIN_LABEL}`], true);
  launchctl(["bootstrap", domain(), file], false);
  log(`installed the login item; it runs on every login and writes to ${logFile}`);
  log("uninstall with: npm run web -- --uninstall-login-item");
}

function uninstallLoginItem() {
  const home = os.homedir();
  const file = plistPath(home);
  launchctl(["bootout", `${domain()}/${LOGIN_LABEL}`], true);
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
    log(`removed ${file}`);
  } else {
    log(`no login item at ${file}`);
  }
}

async function loginItemStatus() {
  const home = os.homedir();
  const file = plistPath(home);
  console.log(`foreman web: plist ${fs.existsSync(file) ? `present at ${file}` : `missing (${file})`}`);

  const printed = launchctl(["print", `${domain()}/${LOGIN_LABEL}`], true);
  const loaded = !printed.error && printed.status === 0;
  console.log(`foreman web: launchctl ${loaded ? "lists the job" : "does not list the job"} (${domain()}/${LOGIN_LABEL})`);

  const port = portFromEnv();
  const url = `http://127.0.0.1:${port}/`;
  console.log(`foreman web: server ${(await isServing(url)) ? `answers at ${url}` : `does not answer at ${url}`}`);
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

async function cli() {
  const args = process.argv.slice(2);
  if (args.includes("--install-login-item")) return installLoginItem();
  if (args.includes("--uninstall-login-item")) return uninstallLoginItem();
  if (args.includes("--login-item-status")) return loginItemStatus();
  return main();
}

// Run only when this file is the entry point (`node src/web.js`, `npm run web`,
// the linked `foreman-web`): importing it from a test must not start anything.
function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(SELF);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  cli().catch((error) => {
    console.error(`foreman web: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
