// The long-command watchdog: a process left running in a build worktree past
// FOREMAN_SHELL_MAX_S is killed and the builder gets a note saying why.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

process.env.FOREMAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-long-"));
process.env.FOREMAN_OPENCODE = "/bin/true";
process.env.FOREMAN_SHELL_MAX_S = "1";
const C = await import("../src/core.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("etime parses mm:ss, hh:mm:ss and dd-hh:mm:ss", () => {
  assert.equal(C.etimeSeconds("00:07"), 7);
  assert.equal(C.etimeSeconds("02:05"), 125);
  assert.equal(C.etimeSeconds("1:00:00"), 3600);
  assert.equal(C.etimeSeconds("2-00:00:01"), 172801);
});

test("a command over the limit in a running build worktree is killed and the builder told", async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-long-proj-")));
  execFileSync("git", ["init", "-q"], { cwd: project });
  const wt = path.join(project, ".foreman", "wt", "tlong");
  fs.mkdirSync(wt, { recursive: true });
  const id = C.createTask({ title: "long", spec: "x", files: [], mode: "build", project, depends_on: ["tno-such"] });
  C.setMeta(id, { state: "running", cwd: wt, session: null });

  const young = spawn("sleep", ["30"], { cwd: project, stdio: "ignore" }); // outside the worktree
  const old = spawn("sleep", ["30"], { cwd: wt, stdio: "ignore" });
  try {
    await sleep(2500);
    const killed = C.killLongCommands(C.allTasks(), { force: true });
    assert.deepEqual(killed.map((k) => k.pid), [old.pid]);
    await sleep(200);
    assert.ok(!alive(old.pid), "the old command in the worktree is gone");
    assert.ok(alive(young.pid), "a process outside the worktree is left alone");
    const notes = JSON.parse(fs.readFileSync(path.join(C.taskDir(id), "notes.json"), "utf8"));
    assert.match(notes.at(-1).text, /ran over 1 s/);
  } finally {
    for (const p of [young, old]) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  }
});
