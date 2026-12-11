// Per-task shell command limit (delegate's `command_max_s`, stored as
// `commandMaxS`): validation, meta storage, the watchdog's per-task choice
// and the launch-prompt line. No builder really runs: FOREMAN_OPENCODE is a
// script that records each run's arguments and exits. FOREMAN_SHELL_MAX_S=1
// makes the default limit 1 s here, so the watchdog tests stay fast while a
// raised per-task limit (minimum 30 s) leaves a 2 s command alone.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-cmdlimit-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_SHELL_MAX_S = "1";

const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 1; fi
printf '%s\\n' "$*" >> "$FOREMAN_EXIT.runs"
printf '\\036\\n' >> "$FOREMAN_EXIT.runs"
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
const ops = await import("../src/ops.js");

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let repoN = 0;
function repo(name) {
  repoN += 1;
  const dir = path.join(base, name || `p${repoN}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  return dir;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(25); }
  assert.fail(`timed out waiting for ${label}`);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const runsOf = (id) => {
  try { return fs.readFileSync(path.join(C.taskDir(id), "exit.runs"), "utf8").split("\u001e\n").filter((r) => r.trim()); }
  catch { return []; }
};
const expectedLine = (n) => `Command limit for this task: ${n} s per shell command (this replaces the 120 s rule in your instructions). Pass a matching timeout to your shell tool (${n * 1000} ms) and wrap test runs in timeout ${n - 30}.`;

test("commandLimitS picks the per-task limit, else the default; invalid values fall back", () => {
  assert.equal(C.SHELL_MAX_S, 1, "this file sets FOREMAN_SHELL_MAX_S=1");
  assert.equal(C.commandLimitS({}), C.SHELL_MAX_S);
  assert.equal(C.commandLimitS(null), C.SHELL_MAX_S);
  assert.equal(C.commandLimitS({ commandMaxS: null }), C.SHELL_MAX_S);
  assert.equal(C.commandLimitS({ commandMaxS: 0 }), C.SHELL_MAX_S);
  assert.equal(C.commandLimitS({ commandMaxS: 300 }), 300);
  assert.equal(C.commandLimitS({ commandMaxS: 30 }), 30, "the minimum");
  assert.equal(C.commandLimitS({ commandMaxS: 900 }), 900, "the maximum");
  assert.equal(C.commandLimitS({ commandMaxS: 29 }), C.SHELL_MAX_S, "below the range in a hand-edited meta");
  assert.equal(C.commandLimitS({ commandMaxS: 901 }), C.SHELL_MAX_S, "above the range in a hand-edited meta");
  assert.equal(C.commandLimitS({ commandMaxS: 300.5 }), C.SHELL_MAX_S, "not an integer");
});

test("the launch line is exact when a limit is set and empty otherwise", () => {
  assert.equal(C.commandLimitLine({ commandMaxS: 300 }), expectedLine(300));
  assert.equal(C.commandLimitLine({ commandMaxS: 30 }), expectedLine(30));
  assert.equal(C.commandLimitLine({ commandMaxS: 900 }), expectedLine(900));
  assert.equal(C.commandLimitLine({}), "");
  assert.equal(C.commandLimitLine(null), "");
  assert.equal(C.commandLimitLine({ commandMaxS: 29 }), "", "an out-of-range meta value gets no line");
});

test("createTask validates command_max_s (integer 30..900) and stores commandMaxS", () => {
  const proj = repo();
  for (const bad of [29, 901, 0, -5, 150.5, "300", NaN]) {
    assert.throws(
      () => C.createTask({ title: "bad", spec: "x", project: proj, command_max_s: bad }),
      /command_max_s must be an integer between 30 and 900/,
      `command_max_s=${String(bad)} is refused`,
    );
  }
  for (const ok of [30, 150, 900]) {
    const id = C.createTask({ title: "ok", spec: "x", project: proj, command_max_s: ok });
    assert.equal(C.meta(id).commandMaxS, ok);
  }
  const unset = C.createTask({ title: "unset", spec: "x", project: proj });
  assert.equal(C.meta(unset).commandMaxS, null, "unset stores null: the default limit applies");
  const aliased = C.createTask({ title: "alias", spec: "x", project: proj, commandMaxS: 450 });
  assert.equal(C.meta(aliased).commandMaxS, 450, "the meta name is accepted too");
});

test("killLongCommands kills over the task's own limit, not the default", async () => {
  const proj = repo();
  const wtDefault = path.join(proj, ".foreman", "wt", "tdefault");
  const wtRaised = path.join(proj, ".foreman", "wt", "traised");
  fs.mkdirSync(wtDefault, { recursive: true });
  fs.mkdirSync(wtRaised, { recursive: true });
  const idDefault = C.createTask({ title: "default", spec: "x", files: [], mode: "build", project: proj, depends_on: ["tno-such"] });
  C.setMeta(idDefault, { state: "running", cwd: wtDefault, session: null });
  const idRaised = C.createTask({ title: "raised", spec: "x", files: [], mode: "build", project: proj, depends_on: ["tno-such"], command_max_s: 300 });
  C.setMeta(idRaised, { state: "running", cwd: wtRaised, session: null });

  const oldDefault = spawn("sh", ["-c", "sleep 30; true"], { cwd: wtDefault, stdio: "ignore" });
  const oldRaised = spawn("sh", ["-c", "sleep 30; true"], { cwd: wtRaised, stdio: "ignore" });
  try {
    await sleep(2500); // over the 1 s default here, far under the raised 300 s
    const killed = C.killLongCommands(C.allTasks(), { force: true });
    assert.ok(killed.map((k) => k.pid).includes(oldDefault.pid), "the default-limit task's command is killed");
    assert.ok(!killed.map((k) => k.pid).includes(oldRaised.pid), "the raised-limit task's command is left alone");
    assert.ok(alive(oldRaised.pid), "the raised-limit command is still running");
    await sleep(200);
    assert.ok(!alive(oldDefault.pid), "the default-limit command is gone");

    const notes = JSON.parse(fs.readFileSync(path.join(C.taskDir(idDefault), "notes.json"), "utf8"));
    assert.match(notes.at(-1).text, /ran over 1 s/, "the builder note names the task's limit");
    assert.match(notes.at(-1).text, /planner can raise this task's limit with command_max_s/);

    const log = fs.readFileSync(C.LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const killedLog = log.filter((l) => l.kind === "killed" && l.to === idDefault).at(-1);
    assert.ok(killedLog, "the kill is logged");
    assert.match(killedLog.text, /commands over 1 s:/, "the log names the task's limit");
    assert.match(killedLog.text, /planner can raise this task's limit with command_max_s/, "the log tells the planner how to raise it");
  } finally {
    for (const p of [oldDefault, oldRaised]) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
    C.setMeta(idDefault, { state: "stopped" });
    C.setMeta(idRaised, { state: "stopped" });
  }
});

test("the first prompt carries the command-limit line only when the task sets one", async () => {
  const proj = repo();
  const raised = C.createTask({ title: "raised", spec: "Build it.", project: proj, command_max_s: 300 });
  assert.equal(C.startTask(raised), "started");
  await until(() => runsOf(raised).length >= 1, "the raised task's run");
  assert.ok(runsOf(raised)[0].includes(expectedLine(300)), "the prompt has the exact line");
  assert.equal(C.meta(raised).commandMaxS, 300, "launch and runBuilder keep commandMaxS");

  const plain = C.createTask({ title: "plain", spec: "Build it.", project: proj });
  assert.equal(C.startTask(plain), "started");
  await until(() => runsOf(plain).length >= 1, "the plain task's run");
  assert.doesNotMatch(runsOf(plain)[0], /Command limit for this task/, "no line without a per-task limit");
  assert.equal(C.meta(plain).commandMaxS, null);
});

test("reply keeps commandMaxS, and so does the patch reopen applies", async () => {
  const proj = repo();
  const id = C.createTask({ title: "again", spec: "Build it.", project: proj, command_max_s: 300 });
  assert.equal(C.startTask(id), "started");
  await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), "the first run to end");
  C.setMeta(id, { state: "stopped" }); // a stopped builder, as reply() restarts one
  await ops.reply({ task: id, text: "keep going", by: "OPUS" });
  assert.equal(C.meta(id).commandMaxS, 300, "reply (and its runBuilder) keep the limit");
  await until(() => runsOf(id).length >= 2, "the follow-up run");

  // The exact fields server.js's reopen sets on meta (src/server.js reopen):
  // none of them may reset commandMaxS.
  C.setMeta(id, { round: 2, base: "x", branch: "foreman/x-r2", cwd: proj, target: "main", linkedNodeModules: false, stopReason: null, stallReported: null, budgetReported: null, started: C.now(), progress: "round 2", review: null });
  assert.equal(C.meta(id).commandMaxS, 300, "reopen keeps the limit");
});

// ── through the planner MCP tools ──
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const mcpBase = path.join(base, "mcp");
const mcpHome = path.join(mcpBase, "home");
const mcpProj = path.join(mcpBase, "proj");
let client;

before(async () => {
  fs.mkdirSync(mcpProj, { recursive: true });
  git(mcpProj, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(mcpProj, "a.txt"), "a\n");
  git(mcpProj, "add", "-A");
  git(mcpProj, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER, "planner"], cwd: mcpProj, stderr: "ignore",
    env: { ...process.env, FOREMAN_HOME: mcpHome, FOREMAN_OPENCODE: "/bin/true" },
  });
  client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
});
after(async () => { await client?.close(); });

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
};
const callMaybeThrows = async (name, args) => {
  try { return await call(name, args); }
  catch (e) { return { text: String(e.message || e), isError: true }; }
};
const mcpMeta = (id) => JSON.parse(fs.readFileSync(path.join(mcpHome, "tasks", id, "meta.json"), "utf8"));
const mcpTaskCount = () => (fs.existsSync(path.join(mcpHome, "tasks")) ? fs.readdirSync(path.join(mcpHome, "tasks")).length : 0);

test("delegate and delegate_batch expose command_max_s in the required range, described", async () => {
  const { tools } = await client.listTools();
  const described = "Longest a single builder shell command may run before foreman kills it (default 150). Raise it for projects whose full build or test run takes longer (Swift/Xcode, big monorepos).";
  const delegate = tools.find((t) => t.name === "delegate");
  const prop = delegate.inputSchema.properties.command_max_s;
  assert.ok(prop, "delegate has command_max_s");
  assert.match(prop.description, new RegExp(described.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(prop.minimum, 30);
  assert.equal(prop.maximum, 900);

  const batch = tools.find((t) => t.name === "delegate_batch");
  const taskProp = batch.inputSchema.properties.tasks.items.properties.command_max_s;
  assert.ok(taskProp, "each batch task has command_max_s");
  assert.equal(taskProp.minimum, 30);
  assert.equal(taskProp.maximum, 900);
  const topProp = batch.inputSchema.properties.command_max_s;
  assert.ok(topProp, "the batch top level has command_max_s as a default");
  assert.equal(topProp.minimum, 30);
  assert.equal(topProp.maximum, 900);
});

test("delegate refuses out-of-range command_max_s and creates nothing", async () => {
  const before2 = mcpTaskCount();
  for (const bad of [29, 901, 150.5]) {
    const r = await callMaybeThrows("delegate", { title: "bad", spec: "look", mode: "scout", command_max_s: bad });
    assert.equal(r.isError, true, `delegate with command_max_s=${bad} is refused`);
  }
  assert.equal(mcpTaskCount(), before2, "no task was created");
});

test("delegate stores command_max_s as commandMaxS in meta", async () => {
  const r = await call("delegate", { title: "swift", spec: "look", mode: "scout", command_max_s: 300 });
  assert.equal(r.isError, false, r.text);
  const id = r.text.match(/^(t\w+)/m)[1];
  assert.equal(mcpMeta(id).commandMaxS, 300);

  const plain = await call("delegate", { title: "plain", spec: "look", mode: "scout" });
  const plainId = plain.text.match(/^(t\w+)/m)[1];
  assert.equal(mcpMeta(plainId).commandMaxS, null, "without it, meta keeps null");
});

test("delegate_batch: the top-level command_max_s defaults every task, a task's own wins", async () => {
  const r = await call("delegate_batch", {
    command_max_s: 600,
    tasks: [
      { key: "k1", title: "one", spec: "look", mode: "scout" },
      { key: "k2", title: "two", spec: "look", mode: "scout", command_max_s: 450 },
    ],
  });
  assert.equal(r.isError, false, r.text);
  const idOf = (key) => r.text.match(new RegExp(`${key} → (t\\w+)`))[1];
  assert.equal(mcpMeta(idOf("k1")).commandMaxS, 600, "the batch default applies");
  assert.equal(mcpMeta(idOf("k2")).commandMaxS, 450, "the task's own limit wins");

  const before2 = mcpTaskCount();
  const bad = await callMaybeThrows("delegate_batch", {
    command_max_s: 901,
    tasks: [{ key: "k3", title: "three", spec: "look", mode: "scout" }],
  });
  assert.equal(bad.isError, true, "an out-of-range batch default is refused");
  assert.equal(mcpTaskCount(), before2, "no task was created");
});
