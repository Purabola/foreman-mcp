// Tests for src/web.js's launchd login item. buildPlist is pure: nothing here
// touches launchctl or the real ~/Library/LaunchAgents.
import test from "node:test";
import assert from "node:assert/strict";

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

test("buildPlist starts at login and restarts only after a crash", () => {
  const plist = W.buildPlist(opts);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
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
