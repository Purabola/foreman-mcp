// The dashboard must listen before it loads project data. In a real launchd
// run it never listened: a `git rev-parse` child inside ~/Documents hung while
// macOS waited for the privacy prompt, and the server awaited it first. This
// test puts a git that never returns at the front of PATH and checks that the
// server still answers, that the project shows meanwhile, and that the child is
// killed at its deadline. (git.test.ts pins the kill itself, deterministically.)
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Snapshot } from "../shared/types.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-startup-test-"));
process.env.FOREMAN_HOME = home;

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-startup-bin-"));
const pidFile = path.join(bin, "git.pid");
// The script replaces itself with sleep, so the pid it writes is the child the
// helper has to kill.
fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });

// A registered project is enough for the store to ask git for its branch.
const projectRoot = path.join(home, "project");
fs.mkdirSync(projectRoot, { recursive: true });
fs.writeFileSync(
  path.join(home, "projects.json"),
  JSON.stringify([{ root: projectRoot, addedAt: Date.now() }], null, 2),
);

const savedPath = process.env.PATH;
process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;

const { createServer } = await import("./http.ts");
const { createOpusStub } = await import("./opus-stub.ts");
const { createServiceStub } = await import("./services.ts");

const gitTimeoutMs = 1_500;
const startedAt = Date.now();
const server = await createServer({
  port: 0,
  home,
  watch: false,
  opus: createOpusStub(),
  services: createServiceStub(),
  gitTimeoutMs,
});
const listenMs = Date.now() - startedAt;

after(async () => {
  await server.close();
  process.env.PATH = savedPath;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function gitPid(): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const raw = fs.readFileSync(pidFile, "utf8").trim();
      if (raw) {
        const pid = Number(raw);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    } catch {
      /* the child has not started yet */
    }
    await sleep(20);
  }
  return 0;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("createServer listens while a git child hangs, and the child is killed", async () => {
  assert.ok(listenMs < 2_000, `createServer listened after ${listenMs} ms`);

  const res = await fetch(`${server.url}/api/snapshot`);
  assert.equal(res.status, 200);
  const snapshot = (await res.json()) as Snapshot;
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.projects[0].name, "project");
  // No branch yet: the lookup is still out with git, and the project shows now.
  assert.equal(snapshot.projects[0].branch, null);

  const pid = await gitPid();
  assert.ok(pid > 0, "the git child started");
  assert.equal(alive(pid), true, "git is still hanging at this point");

  // Past the deadline the child is gone, not left behind.
  await sleep(gitTimeoutMs - (Date.now() - startedAt) + 500);
  assert.equal(alive(pid), false, `git child ${pid} was killed at the timeout`);

  // The project is still there, with no branch: the failed read is not fatal.
  const after = (await (await fetch(`${server.url}/api/snapshot`)).json()) as Snapshot;
  assert.equal(after.projects.length, 1);
  assert.equal(after.projects[0].branch, null);
});
