// Project rules reach the planner (rules tool, board) and every builder's first
// message; scouts never sweep the user's own processes, and a scout waiting on
// the architect is not stopped by its time limit.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-rules-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
delete process.env.FOREMAN_MODEL;

// A fake OpenCode that records each run's arguments next to the task's exit file.
const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$FOREMAN_EXIT.runs"
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function repo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  return dir;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function planner(cwd) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, "planner"],
    cwd,
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: cli },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).content.map((c) => c.text).join("\n");
  return { client, call };
}

test("the rules tool sets and reads project rules, board shows them, a builder gets them", async (t) => {
  const proj = repo("p1");
  const { client, call } = await planner(proj);
  t.after(() => client.close());

  assert.match(await call("rules", { action: "get" }), /No project rules set/);
  assert.match(await call("rules", { action: "set" }), /set needs text/);
  assert.match(await call("rules", { action: "set", text: "- Use tabs.\n- Run npm test before done." }), /Saved .*rules\.md/);
  assert.match(await call("rules", { action: "get" }), /Use tabs\./);
  assert.equal(fs.readFileSync(path.join(proj, ".foreman", "rules.md"), "utf8").trim(), "- Use tabs.\n- Run npm test before done.");
  assert.equal(git(proj, "status", "--porcelain"), "", ".foreman/ stays out of git");
  assert.match(await call("board", {}), /Project rules \(2 lines\)/);

  const out = await call("delegate", { title: "t", spec: "Do the thing.", files: ["a.txt"] });
  const id = /(tmx[a-z0-9]+)/.exec(out)[1];
  const runs = path.join(home, "tasks", id, "exit.runs");
  for (let i = 0; i < 100 && !fs.existsSync(runs); i += 1) await sleep(50);
  const first = fs.readFileSync(runs, "utf8");
  assert.match(first, /## Project rules/);
  assert.ok(first.indexOf("## Project rules") < first.indexOf("SPEC:"), "rules come before the spec");
  assert.match(first, /Use tabs\./);

  assert.match(await call("rules", { action: "set", text: "" }), /Cleared the project rules/);
  assert.equal(fs.existsSync(path.join(proj, ".foreman", "rules.md")), false);
});

test("stopping a scout never kills other processes in the user's checkout", () => {
  const proj = repo("p2");
  // A stand-in for the user's dev server, running in the project checkout.
  const server = spawn("sleep", ["30"], { cwd: proj, stdio: "ignore", detached: true });
  try {
    assert.deepEqual(C.killTaskOrphans({ mode: "scout", cwd: proj }), []);
    process.kill(server.pid, 0); // still alive: throws if it was killed
  } finally {
    try { process.kill(server.pid, "SIGKILL"); } catch {}
  }
});

test("a scout's time limit waits while it has an unanswered question", () => {
  const proj = repo("p3");
  const id = C.createTask({ title: "scout", spec: "Look.", mode: "scout", project: proj, max_minutes: 1 });
  const started = new Date(Date.now() - 5 * 60_000).toISOString();
  C.setMeta(id, { state: "running", started, runStarted: started, pid: 999999, cwd: proj });
  fs.mkdirSync(path.join(home, "tasks", id, "questions"), { recursive: true });
  fs.writeFileSync(path.join(home, "tasks", id, "questions", "q1.json"), JSON.stringify({ question: "which?" }));
  C.sweepExits();
  assert.notEqual(C.meta(id).state, "done", "not stopped while waiting on the architect");
  assert.equal(fs.existsSync(path.join(home, "tasks", id, "done.json")), false);
});

test("stopTask settles the task at once and never restarts it, whatever the reason", async () => {
  const proj = repo("p4");
  const id = C.createTask({ title: "scout", spec: "Look.", mode: "scout", project: proj });
  C.setMeta(id, { state: "running", started: new Date().toISOString(), runStarted: new Date().toISOString(), pid: 999999, cwd: proj, session: "ses_x" });
  C.addNote(id, "one more thing", "note"); // a queued follow-up must not restart a stopped task
  const runs = path.join(home, "tasks", id, "exit.runs");
  const msg = await C.stopTask(id, "bench run ended", 0);
  assert.match(msg, /Stopped/);
  const m = C.meta(id);
  assert.equal(m.state, "stopped");
  assert.equal(m.exitReported, true);
  assert.equal(m.stopReason, "bench run ended");
  C.sweepExits();
  assert.equal(fs.existsSync(runs), false, "no builder was restarted");
});
