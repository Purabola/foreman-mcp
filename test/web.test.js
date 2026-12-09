// Tests for src/web.js's launchd login item and for the server's shutdown log.
// Both are pure enough to test: buildPlist and createShutdownLog take their
// inputs (home, log path, writer, clock), so nothing here touches launchctl, the
// real ~/Library/LaunchAgents or the real ~/.foreman/web.log.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

const W = await import("../src/web.js");

const opts = {
  home: "/Users/ann",
  nodePath: "/usr/local/bin/node",
  scriptPath: "/Users/ann/code/foreman/src/web.js",
  workingDirectory: "/Users/ann/code/foreman",
  port: 4319,
  logPath: "/Users/ann/.foreman/web.log",
};

test("buildPlist names the job and runs node src/web.js --no-open", () => {
  const plist = W.buildPlist(opts);
  assert.match(plist, /<key>Label<\/key>\s*<string>com\.foreman\.web<\/string>/);
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>/);
  assert.match(plist, /<string>\/Users\/ann\/code\/foreman\/src\/web\.js<\/string>/);
  assert.match(plist, /<string>--no-open<\/string>/);
  assert.match(plist, /<key>WorkingDirectory<\/key>\s*<string>\/Users\/ann\/code\/foreman<\/string>/);
});

test("buildPlist always restarts the server, throttled so a crash loop cannot spin", () => {
  const plist = W.buildPlist(opts);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  // KeepAlive true, not { SuccessfulExit: false }: a clean exit 0 (a handled
  // SIGTERM) must also come back. bootout from --uninstall-login-item is what
  // stops the job for good.
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.doesNotMatch(plist, /SuccessfulExit/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
});

test("buildPlist passes HOME, PORT and a PATH that finds node, brew and claude", () => {
  const plist = W.buildPlist(opts);
  assert.match(plist, /<key>HOME<\/key>\s*<string>\/Users\/ann<\/string>/);
  assert.match(plist, /<key>PORT<\/key>\s*<string>4319<\/string>/);
  const pathMatch = plist.match(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/);
  assert.ok(pathMatch, "a PATH entry");
  const parts = pathMatch[1].split(":");
  assert.equal(parts[0], "/usr/local/bin");
  assert.ok(parts.includes("/opt/homebrew/bin"));
  assert.ok(parts.includes("/Users/ann/.local/bin"));
});

test("buildPlist defaults the port and log path", () => {
  const plist = W.buildPlist({ home: "/Users/ann", nodePath: "/usr/bin/node" });
  assert.match(plist, /<key>PORT<\/key>\s*<string>4319<\/string>/);
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/Users\/ann\/\.foreman\/web\.log<\/string>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/Users\/ann\/\.foreman\/web\.log<\/string>/);
});

test("buildPlist escapes XML in paths", () => {
  const plist = W.buildPlist({
    ...opts,
    nodePath: "/opt/a & b/node",
    scriptPath: "/opt/<weird>/src/web.js",
  });
  assert.match(plist, /<string>\/opt\/a &amp; b\/node<\/string>/);
  assert.match(plist, /<string>\/opt\/&lt;weird&gt;\/src\/web\.js<\/string>/);
  assert.doesNotMatch(plist, /<string>\/opt\/<weird>/);
  assert.doesNotMatch(plist, /a & b\/node/);
});

// ── the node the login item runs ──
//
// process.execPath is /opt/homebrew/Cellar/node/<ver>/bin/node, which a brew
// upgrade deletes. The plist must name a path that survives it.

function chooser({ present = [], runnable = [], shell = "", fallback = "/usr/local/Cellar/node/24.1.0/bin/node" } = {}) {
  const asked = [];
  const path = W.stableNodePath({
    exists: (file) => present.includes(file),
    runs: (file) => {
      asked.push(file);
      return runnable.includes(file);
    },
    fromShell: () => shell,
    fallback,
  });
  return { path, asked };
}

test("the login item prefers the stable Homebrew node over the Cellar path", () => {
  const homebrew = "/opt/homebrew/bin/node";
  const { path, asked } = chooser({
    present: [homebrew, "/usr/local/bin/node"],
    runnable: [homebrew, "/usr/local/bin/node"],
  });
  assert.equal(path, homebrew);
  assert.ok(asked.includes(homebrew));
  assert.doesNotMatch(path, /Cellar/);
});

test("a missing or broken /opt/homebrew node falls back to /usr/local/bin/node", () => {
  const broken = chooser({ present: ["/opt/homebrew/bin/node", "/usr/local/bin/node"], runnable: ["/usr/local/bin/node"] });
  assert.equal(broken.path, "/usr/local/bin/node");

  const missing = chooser({ present: ["/usr/local/bin/node"], runnable: ["/usr/local/bin/node"] });
  assert.equal(missing.path, "/usr/local/bin/node");
});

test("with no standard node the login shell's node wins", () => {
  const shell = "/Users/ann/.nvm/versions/node/v24.1.0/bin/node";
  const { path } = chooser({ present: [shell], runnable: [shell], shell });
  assert.equal(path, shell);
});

test("a shell node that does not run is not used", () => {
  const shell = "/Users/ann/.nvm/versions/node/v24.1.0/bin/node";
  const { path } = chooser({ present: [shell], runnable: [], shell, fallback: "/usr/bin/node" });
  assert.equal(path, "/usr/bin/node");
});

test("the running interpreter is the last resort", () => {
  const { path } = chooser({ fallback: "/somewhere/node" });
  assert.equal(path, "/somewhere/node");
});

// ── the macOS privacy line ──

test("blockedAccessLine finds the newest blocked-access line", () => {
  const log = [
    "foreman web: app is up to date",
    "foreman web: macOS blocked access to /Users/ann/Documents/Projects/a. Allow it in System Settings > Privacy & Security > Files and Folders (or Full Disk Access) for /opt/homebrew/bin/node.",
    "foreman web: starting the server on http://127.0.0.1:4319/",
    "foreman web: macOS blocked access to /Users/ann/Desktop/b. Allow it in System Settings > Privacy & Security > Files and Folders (or Full Disk Access) for /opt/homebrew/bin/node.",
    "",
  ].join("\n");
  const line = W.blockedAccessLine(log);
  assert.ok(line);
  assert.match(line, /Desktop\/b/);
  assert.doesNotMatch(line, /Documents\/a/);
});

test("blockedAccessLine is null when the log says nothing about a block", () => {
  assert.equal(W.blockedAccessLine("foreman web: listening\n"), null);
  assert.equal(W.blockedAccessLine(""), null);
  assert.equal(W.blockedAccessLine(undefined), null);
});

// ── the shutdown log (web/server/index.ts) ──
//
// KeepAlive true means the job comes back after any exit, so this line is the
// only record of why it went down. The writer is injected: nothing here touches
// ~/.foreman/web.log, and nothing starts a server.

const S = await import("../web/server/index.ts");

function captured(options = {}) {
  const lines = [];
  const log = S.createShutdownLog({
    write: (line) => lines.push(line),
    now: () => new Date("2026-12-08T14:03:11.412Z"),
    sender: () => null,
    ...options,
  });
  return { log, lines };
}

test("the shutdown log stamps the server's start line", () => {
  const { log, lines } = captured();
  log.started("http://127.0.0.1:4319/");
  assert.deepEqual(lines, ["2026-12-08T14:03:11.412Z foreman web server: listening on http://127.0.0.1:4319/"]);
});

test("the shutdown log says sender unknown when the signal's sender cannot be read", () => {
  const { log, lines } = captured();
  log.stopping("SIGTERM");
  assert.deepEqual(lines, [
    "2026-12-08T14:03:11.412Z foreman web server: shutting down on SIGTERM: sender unknown",
  ]);
});

test("the shutdown log names the sender's pid and command line when it has them", () => {
  const { log, lines } = captured({ sender: () => "pid 924: bash -lc 'kill -TERM 4319'" });
  log.stopping("SIGINT");
  assert.deepEqual(lines, [
    "2026-12-08T14:03:11.412Z foreman web server: shutting down on SIGINT: pid 924: bash -lc 'kill -TERM 4319'",
  ]);
});

test("the shutdown log writes an uncaught exception with its stack", () => {
  const { log, lines } = captured();
  const error = new TypeError("boom");
  log.crash("uncaught exception", error);
  assert.equal(lines.length, 1);
  assert.ok(error.stack, "a stack to log");
  assert.equal(lines[0], `2026-12-08T14:03:11.412Z foreman web server: uncaught exception: ${error.stack}`);
  assert.match(lines[0], /uncaught exception: TypeError: boom\n\s+at /);
});

test("the shutdown log writes an unhandled rejection, Error or not", () => {
  const { log, lines } = captured();
  log.crash("unhandled rejection", new Error("nobody caught me"));
  log.crash("unhandled rejection", "a bare string");
  assert.match(lines[0], /unhandled rejection: Error: nobody caught me\n\s+at /);
  assert.match(lines[1], /unhandled rejection: a bare string$/);
});

test("the log lines go to ~/.foreman/web.log by default", () => {
  const log = S.createShutdownLog({ write: () => {} });
  assert.equal(log.file, `${os.homedir()}/.foreman/web.log`);
});
