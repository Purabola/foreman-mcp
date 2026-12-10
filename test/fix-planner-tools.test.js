// Planner tools through a real MCP client: project scoping of every tool,
// foreman's own commit in result(), the API-equivalent cost, wait_any's
// timeout guidance and the new task fields. No builder runs.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-fixtools-")));
const home = path.join(base, "home");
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
    created: "2026-12-08T00:00:00.000Z", session: `ses_${id}`, ...meta }));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
}

const a = repo("a");
const b = repo("b");
const goTokens = JSON.stringify({ type: "step_finish", part: { cost: 0, tokens: { input: 100_000, output: 20_000, reasoning: 10_000, cache: { read: 1_000_000, write: 0 } } } }) + "\n";

// ta: project a, finished build with uncommitted work in its worktree.
const wt = path.join(a, ".foreman", "wt", "ta");
git(a, "worktree", "add", "-q", "-b", "foreman/ta", wt);
fs.writeFileSync(path.join(wt, "new.txt"), "builder work\n");
const baseA = git(a, "rev-parse", "HEAD");
task("ta", { project: a, state: "done", cwd: wt, branch: "foreman/ta", base: baseA, route: "go" },
  { "done.json": JSON.stringify({ summary: "added new.txt (uncommitted)" }), "events.jsonl": goTokens });
// td: project a, running, no question.
task("td", { project: a, state: "running", cwd: a, exitReported: false });
// tb: project b, finished scout. tc: project b, running with an open question.
task("tb", { project: b, mode: "scout", state: "done", cwd: b }, { "done.json": JSON.stringify({ summary: "b findings" }) });
task("tc", { project: b, state: "running", cwd: b, exitReported: false }, {
  "questions/qb.json": JSON.stringify({ question: "Which b colour?", options: [], my_default: "red", t: "2026-12-08T00:00:00.000Z" }),
});

let client;
before(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER, "planner"], cwd: a, stderr: "ignore",
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true" },
  });
  client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
});
after(async () => { await client?.close(); fs.rmSync(base, { recursive: true, force: true }); });

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
};

test("status and board list only this planner's project", async () => {
  const status = await call("status");
  assert.match(status.text, /^ta /m);
  assert.match(status.text, /^td /m);
  assert.doesNotMatch(status.text, /\btb\b|\btc\b/);
  assert.match(status.text, /2 open tasks of other projects not shown/);

  const board = await call("board");
  assert.match(board.text, /ta done/);
  assert.doesNotMatch(board.text, /\btb\b|\btc\b/);
});

test("the open-questions block in wait_any skips other projects' questions", async () => {
  const r = await call("wait_any", { timeout_s: 1 });
  assert.match(r.text, /td \(task td/);
  assert.doesNotMatch(r.text, /Which b colour|tc/);
});

test("mutating tools refuse another project's task", async () => {
  const refusal = new RegExp(`task tb belongs to project ${b}; this planner works on ${a}`);
  const tries = [
    ["answer", { task_id: "tb", question_id: "qb", text: "x" }],
    ["merge", { task_ids: ["tb"] }],
    ["discard", { task_id: "tb" }],
    ["stop", { task_id: "tb" }],
    ["reply", { task_id: "tb", message: "x" }],
    ["note", { task_id: "tb", text: "x" }],
    ["reopen", { task_id: "tb", message: "x" }],
  ];
  for (const [name, args] of tries) {
    const r = await call(name, args);
    assert.equal(r.isError, true, `${name} refuses`);
    assert.match(r.text, refusal, name);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(home, "tasks", "tb", "meta.json"), "utf8"));
  assert.equal(meta.state, "done", "the task is untouched");
  assert.equal(fs.existsSync(path.join(home, "tasks", "tc", "answers", "qb.json")), false);
});

test("read-only tools show another project's task with a label", async () => {
  const status = await call("status", { task_id: "tb" });
  assert.equal(status.isError, false);
  assert.match(status.text, /^NOTE: task tb belongs to project .*; this planner works on .*Read-only view\./);
  const result = await call("result", { task_id: "tb" });
  assert.match(result.text, /^NOTE: task tb belongs to project/);
  assert.match(result.text, /b findings/);
  const own = await call("status", { task_id: "td" });
  assert.doesNotMatch(own.text, /NOTE:/);
});

test("result says when foreman committed the worktree and shows the API-equivalent cost", async () => {
  const r = await call("result", { task_id: "ta" });
  const sha = git(wt, "rev-parse", "--short", "HEAD");
  assert.match(r.text, new RegExp(`foreman committed the worktree as ${sha}`));
  assert.match(r.text, /cost \$0\.0000 \(Go plan; ≈\$0\.0360 at API prices\)/);
  assert.match(r.text, /new\.txt/);
  const again = await call("result", { task_id: "ta" });
  assert.match(again.text, new RegExp(`foreman committed the worktree as ${sha}`), "still said on a second review");

  const status = await call("status");
  assert.match(status.text, /^ta .*\(Go plan; ≈\$0\.0360 at API prices\)/m);
  const board = await call("board");
  assert.match(board.text, /Builder cost for this project: \$0\.0000 \(\+ API-price estimate for \$0 runs ≈\$0\.0360\)/);
});

test("wait_any recommends 120-180 s and defaults to 150; tasks take effort and max_minutes", async () => {
  const { tools } = await client.listTools();
  const wait = tools.find((t) => t.name === "wait_any");
  assert.match(wait.description, /Keep timeout_s at 120-180/);
  assert.equal(wait.inputSchema.properties.timeout_s.default, 150);

  const delegate = tools.find((t) => t.name === "delegate");
  assert.deepEqual(delegate.inputSchema.properties.effort.enum, ["low", "high", "max"]);
  assert.match(delegate.inputSchema.properties.effort.description, /low for wiring, glue and small fixes; high for everything else\. max runs as high \(FOREMAN_EFFORT_CAP\)/);
  assert.ok(delegate.inputSchema.properties.max_minutes);
  const batch = tools.find((t) => t.name === "delegate_batch");
  assert.ok(batch.inputSchema.properties.tasks.items.properties.effort);

  const r = await call("delegate", { title: "look", spec: "read it", mode: "scout", effort: "low", depends_on: ["ta"] });
  const id = r.text.match(/^(t\w+)/m)[1];
  const meta = JSON.parse(fs.readFileSync(path.join(home, "tasks", id, "meta.json"), "utf8"));
  assert.equal(meta.effort, "low");
  assert.equal(meta.max_minutes, 10);
  assert.equal(meta.project, a);
});

test("result runs the test only with run_tests, once per commit", async () => {
  const counter = path.join(base, "test-runs.txt");
  const mf = path.join(home, "tasks", "ta", "meta.json");
  fs.writeFileSync(mf, JSON.stringify({ ...JSON.parse(fs.readFileSync(mf, "utf8")), test_cmd: `echo ran >> ${counter}` }));
  const runs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").trim().split("\n").length : 0);

  const plain = await call("result", { task_id: "ta" });
  assert.match(plain.text, /not run here; merge runs it after merging\..*run_tests: true/);
  assert.equal(runs(), 0, "no test run by default");

  const first = await call("result", { task_id: "ta", run_tests: true });
  assert.match(first.text, /: PASS/);
  assert.equal(runs(), 1);
  const again = await call("result", { task_id: "ta", run_tests: true });
  assert.match(again.text, /saved run from .*same commit/);
  assert.equal(runs(), 1, "same commit: the saved run is reused");
  assert.match((await call("result", { task_id: "ta" })).text, /Last run \(.*\): PASS\./);

  fs.writeFileSync(path.join(wt, "more.txt"), "more\n");
  git(wt, "add", "-A");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "more");
  await call("result", { task_id: "ta", run_tests: true });
  assert.equal(runs(), 2, "a new commit runs the test again");
});
