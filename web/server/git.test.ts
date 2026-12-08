// The git helper: every call has a deadline and a kill, and a refusal inside a
// folder macOS protects is reported once. This file never runs real git and
// never reads the user's home.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  blockedAccessMessage,
  gitAsync,
  looksBlocked,
  noteBlockedAccess,
  protectedFolder,
  type GitResult,
} from "./git.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-git-test-"));

function result(overrides: Partial<GitResult> = {}): GitResult {
  return { status: 1, stdout: "", stderr: "", timedOut: false, ...overrides };
}

test("protectedFolder names the three guarded folders and nothing else", () => {
  const home = "/Users/ann";
  assert.equal(protectedFolder("/Users/ann/Documents/Projects/a", home), "/Users/ann/Documents");
  assert.equal(protectedFolder("/Users/ann/Documents", home), "/Users/ann/Documents");
  assert.equal(protectedFolder("/Users/ann/Desktop/b", home), "/Users/ann/Desktop");
  assert.equal(protectedFolder("/Users/ann/Downloads/c/d", home), "/Users/ann/Downloads");
  assert.equal(protectedFolder("/Users/ann/Documents2/x", home), null);
  assert.equal(protectedFolder("/Users/ann/code/x", home), null);
  assert.equal(protectedFolder("/Users/ann", home), null);
});

test("only a timeout, EPERM or a plain refusal inside a guarded folder counts", () => {
  const docs = "/Users/ann/Documents/Projects/a";
  const home = "/Users/ann";
  assert.equal(looksBlocked(result({ timedOut: true }), docs, home), true);
  assert.equal(looksBlocked(result({ errorCode: "EPERM" }), docs, home), true);
  assert.equal(looksBlocked(result({ errorCode: "EACCES" }), docs, home), true);
  assert.equal(looksBlocked(result({ stderr: "fatal: Operation not permitted" }), docs, home), true);
  // A timeout outside a guarded folder is an ordinary failure.
  assert.equal(looksBlocked(result({ timedOut: true }), "/Users/ann/code/x", home), false);
  // A normal git error inside one is not a privacy refusal.
  assert.equal(looksBlocked(result({ stderr: "fatal: not a git repository" }), docs, home), false);
});

test("the refused folder is reported once, with the node path to allow", () => {
  const noted = new Set<string>();
  const lines: string[] = [];
  const home = "/Users/ann";
  const log = (line: string): void => {
    lines.push(line);
  };
  const first = noteBlockedAccess("/Users/ann/Documents/Projects/a", {
    home,
    nodePath: "/opt/homebrew/bin/node",
    log,
    noted,
  });
  const second = noteBlockedAccess("/Users/ann/Documents/Projects/b", { home, log, noted });
  const desktop = noteBlockedAccess("/Users/ann/Desktop/c", { home, nodePath: "/opt/homebrew/bin/node", log, noted });

  assert.equal(first, blockedAccessMessage("/Users/ann/Documents/Projects/a", "/opt/homebrew/bin/node"));
  assert.match(first ?? "", /^foreman web: macOS blocked access to \/Users\/ann\/Documents\/Projects\/a\. Allow it in System Settings > Privacy & Security > Files and Folders \(or Full Disk Access\) for \/opt\/homebrew\/bin\/node\.$/);
  assert.equal(second, null, "one line per folder, not per project");
  assert.ok(desktop, "a second guarded folder is reported");
  assert.equal(lines.length, 2);
});

test("a folder outside the guarded ones is never reported", () => {
  const noted = new Set<string>();
  const lines: string[] = [];
  const line = noteBlockedAccess("/tmp/work", { home: "/Users/ann", log: (text) => lines.push(text), noted });
  assert.equal(line, null);
  assert.deepEqual(lines, []);
});

test("gitAsync kills a child that never returns", async () => {
  // A git that hangs is what macOS protection looks like from Node. The script
  // replaces itself with sleep, so the pid it writes is the one to kill.
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const pidFile = path.join(scratch, "git.pid");
  const fake = path.join(bin, "git");
  fs.writeFileSync(fake, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });

  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
  try {
    const startedAt = Date.now();
    const result = await gitAsync(scratch, ["rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 300 });
    const elapsed = Date.now() - startedAt;

    assert.equal(result.timedOut, true, "the deadline is reported");
    assert.notEqual(result.status, 0);
    assert.ok(elapsed < 5_000, `returned after ${elapsed} ms, not when the child would have finished`);

    // And the child is gone, not left behind: its pid is dead.
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `git child ${pid} was killed`);
  } finally {
    process.env.PATH = savedPath;
  }
});

test("gitAsync returns stdout of a real command", async () => {
  const cwd = path.dirname(fileURLToPath(import.meta.url));
  const result = await gitAsync(cwd, ["--version"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^git version/);
});
