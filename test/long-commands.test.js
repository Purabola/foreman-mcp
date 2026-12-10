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
  const old = spawn("sh", ["-c", "sleep 30; true"], { cwd: wt, stdio: "ignore" }); // a builder's shell command
  try {
    await sleep(2500);
    const killed = C.killLongCommands(C.allTasks(), { force: true });
    assert.ok(killed.map((k) => k.pid).includes(old.pid), "the shell command is killed");
    assert.ok(!killed.map((k) => k.pid).includes(young.pid));
    await sleep(200);
    assert.ok(!alive(old.pid), "the old command in the worktree is gone");
    assert.ok(alive(young.pid), "a process outside the worktree is left alone");
    const notes = JSON.parse(fs.readFileSync(path.join(C.taskDir(id), "notes.json"), "utf8"));
    assert.match(notes.at(-1).text, /ran over 1 s/);
  } finally {
    for (const p of [young, old]) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  }
});

test("protected processes are judged by the executable, not by folder names in the arguments", () => {
  assert.equal(C.protectedProcess("/Users/x/Library/Application Support/ai.opencode.desktop/cli/2.4.6/opencode-cli", "opencode-cli run"), true);
  assert.equal(C.protectedProcess("/Users/x/Library/Application Support/Claude/claude.app/Contents/MacOS/claude", "claude --x"), true);
  assert.equal(C.protectedProcess("/opt/homebrew/bin/node", "/opt/homebrew/bin/node /Users/x/code/foreman-mcp/src/server.js builder"), true, "foreman's own MCP server");
  assert.equal(C.protectedProcess("/bin/sh", '/bin/sh -c "$0" "$@"; echo $? > "$FOREMAN_EXIT" /x/opencode-cli run'), true, "the runBuilder wrapper");
  // A test run inside a worktree of a repo named foreman-mcp, or a claude folder.
  assert.equal(C.protectedProcess("node", "node /Users/x/code/foreman-mcp/.foreman/wt/t1/test/a.test.js"), false);
  assert.equal(C.protectedProcess("node", "node /Users/x/code/foreman-mcp/.foreman/wt/t1/src/server.js planner"), false);
  assert.equal(C.protectedProcess("/bin/sleep", "sleep 30 /Users/x/.claude/worktrees/y"), false);
});

test("a process whose arguments name foreman-mcp is still killed in a build worktree", async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-mcp-long-")));
  execFileSync("git", ["init", "-q"], { cwd: project });
  const wt = path.join(project, ".foreman", "wt", "tlong2");
  fs.mkdirSync(wt, { recursive: true });
  const id = C.createTask({ title: "long2", spec: "x", files: [], mode: "build", project, depends_on: ["tno-such"] });
  C.setMeta(id, { state: "running", cwd: wt, session: null });
  const old = spawn("sh", ["-c", `sleep 30; true # ${wt}/test/a.test.js`], { cwd: wt, stdio: "ignore" });
  try {
    await sleep(2500);
    const killed = C.killLongCommands(C.allTasks(), { force: true });
    assert.ok(killed.map((k) => k.pid).includes(old.pid), "killed although foreman-mcp is in its arguments");
  } finally {
    try { process.kill(old.pid, "SIGKILL"); } catch {}
    C.setMeta(id, { state: "stopped" });
  }
});

test("a build task whose cwd is the user's checkout never has processes killed", async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-long-user-")));
  execFileSync("git", ["init", "-q"], { cwd: project });
  const id = C.createTask({ title: "bad cwd", spec: "x", files: [], mode: "build", project, depends_on: ["tno-such"] });
  C.setMeta(id, { state: "running", cwd: project, branch: null, session: null });
  const user = spawn("sh", ["-c", "sleep 30; true"], { cwd: project, stdio: "ignore" }); // the user's own command
  try {
    await sleep(2500);
    assert.deepEqual(C.killTaskOrphans(C.meta(id)), [], "no orphans are killed in the user's checkout");
    assert.equal(C.killLongCommands(C.allTasks(), { force: true }).filter((k) => k.task === id).length, 0);
    assert.ok(alive(user.pid), "the user's process lives");
    assert.throws(() => C.runBuilder(id, "go"), /outside its worktree/, "a build task never runs there");
  } finally {
    try { process.kill(user.pid, "SIGKILL"); } catch {}
    C.setMeta(id, { state: "stopped" });
  }
});

test("only processes a shell started count as commands; MCP servers OpenCode starts do not", () => {
  const tree = new Map([
    [10, { ppid: 1, comm: "/Users/x/Library/Application Support/ai.opencode.desktop/cli/2.4.6-arm64/opencode-cli" }],
    [20, { ppid: 10, comm: "/Users/x/.local/bin/filmcraft-cli" }],   // MCP server: opencode -> server
    [30, { ppid: 10, comm: "/bin/zsh" }],                              // the shell tool
    [31, { ppid: 30, comm: "node" }],                                  // a test run under it
    [32, { ppid: 31, comm: "node" }],                                  // a worker of that run
  ]);
  assert.equal(C.startedByShell(20, tree), false);
  assert.equal(C.startedByShell(30, tree), true);
  assert.equal(C.startedByShell(31, tree), true);
  assert.equal(C.startedByShell(32, tree), true);
  assert.equal(C.startedByShell(99, tree), false, "unknown pid");
});
