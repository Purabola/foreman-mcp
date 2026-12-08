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
