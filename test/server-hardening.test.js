// Planner and builder tools through a real MCP client, for the review fixes:
// dependency checks in delegate and delegate_batch, result/diff on merged and
// unstarted tasks, plan_step on a broken plan, blocked tasks in wait_any, the
// "plugin will wake you" ending, and wait_answer's unknown and gave-up questions.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-harden-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";
const C = await import("../src/core.js");
const O = await import("../src/owner.js");
const { batchOrder } = await import("../src/server.js");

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
function task(id, meta, files = {}) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", files: [],
    created: "2026-12-10T00:00:00.000Z", ...meta }));
  for (const [f, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  }
}

const clients = [];
after(async () => { for (const c of clients) await c.close().catch(() => {}); fs.rmSync(base, { recursive: true, force: true }); });
async function face(cwd, { role = "planner", session = "" } = {}) {
  const env = { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true" };
  if (session) env.CLAUDE_CODE_SESSION_ID = session; else delete env.CLAUDE_CODE_SESSION_ID;
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER, role], cwd, stderr: "ignore", env }));
  clients.push(client);
  return async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
  };
}
const taskCount = () => fs.readdirSync(path.join(home, "tasks")).length;

const a = repo("a");
task("tgone", { project: a, state: "discarded" });
task("tbroke", { project: a, state: "failed" });
task("tfine", { project: a, state: "merged" });
const call = await face(a);

test("delegate refuses an unknown, discarded or failed dependency and creates nothing", async () => {
  const before = taskCount();
  for (const [dep, why] of [["tnever", /Unknown dependency "tnever"/], ["tgone", /Dependency "tgone" is discarded and will never be merged/],
    ["tbroke", /Dependency "tbroke" is failed/]]) {
    const r = await call("delegate", { title: "x", spec: "y", mode: "scout", depends_on: [dep] });
    assert.equal(r.isError, true, dep);
    assert.match(r.text, /^Not created\./);
    assert.match(r.text, why);
  }
  assert.equal(taskCount(), before, "no task was created");
});

test("delegate_batch checks keys, cycles and dead dependencies before creating anything", async () => {
  const before = taskCount();
  const t = (key, after = []) => ({ key, title: key, spec: "s", mode: "scout", after });
  const tries = [
    [[t("k1"), t("k1")], /Duplicate key: k1/],
    [[t("tfine"), t("k2", ["tfine"])], /Key tfine already names an existing task/],
    [[t("k0"), t("k1", ["k3"]), t("k2", ["k1"]), t("k3", ["k2"])], /Dependency cycle in batch: k1 → k3 → k2 → k1\./],
    [[t("k1", ["k1"])], /Dependency cycle in batch: k1 → k1\./],
    [[t("k1"), t("k2", ["tgone"])], /Task k2: dependency "tgone" is discarded/],
    [[t("k1"), t("k2", ["tbroke"])], /Task k2: dependency "tbroke" is failed/],
    [[t("k1", ["tnever"])], /Task k1: unknown dependency "tnever"/],
  ];
  for (const [tasks, why] of tries) {
    const r = await call("delegate_batch", { tasks });
    assert.equal(r.isError, true, String(why));
    assert.match(r.text, /^Batch refused; no task was created\./);
    assert.match(r.text, why);
  }
  assert.equal(taskCount(), before, "no task was created by any refused batch");
});

test("batchOrder keeps the given order where it can and puts dependencies first", () => {
  const order = batchOrder([{ key: "b", after: ["a"] }, { key: "a", after: [] }, { key: "c", after: ["tx"] }], () => false);
  assert.deepEqual(order.tasks.map((t) => t.key), ["a", "b", "c"]);
});

test("result and diff work on a merged task and say so for an unstarted one", async () => {
  // A real --no-ff merge in repo a, as ops.merge makes it.
  git(a, "switch", "-q", "-c", "foreman/tmerged");
  fs.writeFileSync(path.join(a, "merged.txt"), "landed\n");
  git(a, "add", "-A");
  git(a, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "work");
  git(a, "switch", "-q", "main");
  git(a, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-ff", "-q", "-m", "Merge foreman tmerged", "foreman/tmerged");
  const mergeCommit = git(a, "rev-parse", "HEAD");
  git(a, "branch", "-q", "-D", "foreman/tmerged");
  task("tmerged", { project: a, state: "merged", branch: "foreman/tmerged", base: "0000000", cwd: path.join(a, ".foreman", "wt", "tmerged"),
    mergeCommit, test_cmd: "false" }, { "done.json": { summary: "did it", artifacts: ["shots/x.png"] } });
  const r = await call("result", { task_id: "tmerged" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Merged as [0-9a-f]{7}/);
  assert.match(r.text, /merged\.txt/);
  assert.match(r.text, /not run, the task is merged/);
  const d = await call("diff", { task_id: "tmerged" });
  assert.equal(d.isError, false, d.text);
  assert.match(d.text, /\+landed/);

  task("tnew", { project: a, state: "stopped" }); // never got a branch
  const rn = await call("result", { task_id: "tnew" });
  assert.equal(rn.isError, false, rn.text);
  assert.match(rn.text, /Not started yet: no branch, so no diff\./);
  const dn = await call("diff", { task_id: "tnew" });
  assert.equal(dn.isError, false);
  assert.match(dn.text, /Not started yet/);
  task("tsc", { project: a, mode: "scout", state: "done" });
  assert.match((await call("diff", { task_id: "tsc" })).text, /Scout tasks have no diff\./);
});

test("result shows artifact paths as given when the task has no worktree path", async () => {
  git(a, "branch", "-q", "foreman/tnocwd");
  task("tnocwd", { project: a, state: "done", branch: "foreman/tnocwd", base: git(a, "rev-parse", "HEAD") },
    { "done.json": { summary: "s", artifacts: ["shots/y.png"] } });
  const r = await call("result", { task_id: "tnocwd" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /shots\/y\.png {2}\(missing\)/);
});

test("plan_step refuses a plan file with no steps list instead of crashing", async () => {
  fs.mkdirSync(path.dirname(C.planFile(a)), { recursive: true });
  fs.writeFileSync(C.planFile(a), JSON.stringify({ goal: "broken" }));
  const r = await call("plan_step", { id: "s1", status: "done" });
  assert.equal(r.isError, true);
  assert.match(r.text, /No plan yet/);
});

test("wait_any does not wait on tasks blocked by a dead dependency", async () => {
  const c = repo("c");
  task("tblk", { project: c, state: "queued", depends_on: ["tgone"], waiting: "waiting" });
  const callC = await face(c);
  // The queue marks the task depBlocked and tells the planner once.
  const told = await callC("wait_any", { timeout_s: 20 });
  assert.match(told.text, /STOPPED tblk \(task tblk\): Cannot start: dependency tgone is discarded\./);
  assert.equal(C.meta("tblk").depBlocked, true);
  // After that, wait_any does not wait on it.
  const t0 = Date.now();
  const r = await callC("wait_any", { timeout_s: 20 });
  assert.ok(Date.now() - t0 < 10_000, "returns at once");
  assert.match(r.text, /^No builders running and no events\. Blocked, and will not start until you act: tblk \(task tblk, .+\)\.$/);
});

test("results end with 'the plugin will wake you' while this session's plugin watches", async () => {
  const d = repo("d");
  const callD = await face(d, { session: "ses_plug" });
  const plain = await callD("delegate", { title: "look", spec: "read", mode: "scout" });
  assert.match(plain.text, /Call wait_any to get questions and results\./, "no plugin: wait_any");
  O.claim(d, "ses_plug");
  const woken = await callD("delegate", { title: "look again", spec: "read", mode: "scout" });
  assert.match(woken.text, /The foreman plugin will wake you; end your turn\./);
  assert.doesNotMatch(woken.text, /Call wait_any/);
  const batch = await callD("delegate_batch", { tasks: [{ key: "z1", title: "z", spec: "s", mode: "scout" }] });
  assert.match(batch.text, /The foreman plugin will wake you; end your turn\./);
  O.claim(d, "ses_someone_else");
  const other = await callD("delegate", { title: "look more", spec: "read", mode: "scout" });
  assert.match(other.text, /Call wait_any/, "another session's plugin does not wake this one");
  const { tools } = await clients[clients.length - 1].listTools();
  assert.match(tools.find((t) => t.name === "delegate").description, /wait for events \(wait_any, unless the foreman plugin wakes you\)/);
});

test("wait_answer fails at once on an unknown question", async () => {
  task("tasker", { project: a, state: "running", runStarted: new Date().toISOString() });
  const builder = await face(a, { role: "builder" });
  const t0 = Date.now();
  const r = await builder("wait_answer", { task_id: "tasker", question_id: "qmissing" });
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.isError, true);
  assert.match(r.text, /No question qmissing on task tasker/);
});

test("a question past 20 minutes gets an auto answer file and leaves the open lists", async () => {
  const asked = new Date(Date.now() - 25 * 60_000).toISOString();
  task("tlate", { project: a, state: "running", runStarted: new Date(Date.now() - 30 * 60_000).toISOString(), progress: "waiting for architect: x" }, {
    "questions/qlate.json": { question: "Which way?", options: ["l", "r"], my_default: "l", t: asked },
  });
  const builder = await face(a, { role: "builder" });
  const r = await builder("wait_answer", { task_id: "tlate", question_id: "qlate" });
  assert.match(r.text, /No answer after 20 minutes\. Use your default \(l\)/);
  const ans = JSON.parse(fs.readFileSync(path.join(home, "tasks", "tlate", "answers", "qlate.json"), "utf8"));
  assert.equal(ans.auto, true);
  assert.equal(ans.by, "FOREMAN");
  const E = await import("../src/events.js");
  assert.deepEqual(E.openQuestions([C.meta("tlate")]), []);
});
