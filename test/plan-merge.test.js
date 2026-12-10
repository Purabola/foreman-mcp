// Plan steps and queued notes: a merge closes its step only after the
// tests pass, a finished scout counts toward its step, and note() on a
// finished (or not-yet-started) task saves the note instead of losing it.
// FOREMAN_OPENCODE is /bin/true, so no builder really runs.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-plan-merge-")));
process.env.FOREMAN_HOME = path.join(base, "home");
process.env.FOREMAN_OPENCODE = "/bin/true";
delete process.env.FOREMAN_MAX_PARALLEL;
delete process.env.CLAUDE_CODE_SESSION_ID;

const C = await import("../src/core.js");
const ops = await import("../src/ops.js");

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd, msg) => git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
let n = 0;
function repo() {
  const dir = path.join(base, `p${n += 1}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  commit(dir, "one");
  return dir;
}
const planStatus = (proj, id = "s1") => C.readPlan(proj).steps.find((s) => s.id === id)?.status;
function writeDoingPlan(proj, id = "s1") {
  C.writePlan(proj, { goal: "g", steps: [{ id, title: `step ${id}`, status: "doing" }] });
}
// A done build task with a real worktree on foreman/<id> and one commit.
function builtTask(proj, { plan_step = null, state = "done" } = {}) {
  const id = C.createTask({ title: `task ${n}`, spec: "x", project: proj, plan_step, depends_on: ["tnever"] });
  const branch = `foreman/${id}`;
  const cwd = path.join(proj, ".foreman", "wt", id);
  C.addExclude(proj, ".foreman/");
  const head = git(proj, "rev-parse", "HEAD");
  git(proj, "worktree", "add", "-q", "-b", branch, cwd, head);
  fs.writeFileSync(path.join(cwd, "b.txt"), "from the builder\n");
  git(cwd, "add", "-A");
  commit(cwd, "work");
  C.setMeta(id, { state, branch, cwd, base: head, target: "main", started: C.now() });
  return id;
}
function plainTask(proj, { mode = "build", plan_step = null, state } = {}) {
  const id = C.createTask({ title: `task ${n}`, spec: "x", project: proj, mode, plan_step, depends_on: ["tnever"] });
  if (state) C.setMeta(id, { state });
  return id;
}

test("merge with failing tests leaves the plan step doing and says it stays open", async () => {
  const proj = repo();
  writeDoingPlan(proj);
  const id = builtTask(proj, { plan_step: "s1" });
  const out = await ops.merge({ taskIds: [id], testCmd: `node -e "process.exit(1)"`, by: "OPUS" });
  assert.match(out, /merged/);
  assert.match(out, new RegExp(`TESTS FAIL after ${id} \\(exit 1\\)\\. Stopped merging\\.`));
  assert.match(out, new RegExp(`plan step s1 stays open: tests failed after ${id}`));
  assert.doesNotMatch(out, /plan step s1 → done/);
  assert.equal(planStatus(proj), "doing");
  assert.equal(C.meta(id).state, "merged", "the git merge itself happened");
});

test("merge with passing tests closes the plan step", async () => {
  const proj = repo();
  writeDoingPlan(proj);
  const id = builtTask(proj, { plan_step: "s1" });
  const out = await ops.merge({ taskIds: [id], testCmd: "true", by: "OPUS" });
  assert.match(out, new RegExp(`tests pass after ${id}`));
  assert.match(out, /plan step s1 → done/);
  assert.equal(planStatus(proj), "done");
});

test("merge with no test command closes the plan step right away", async () => {
  const proj = repo();
  writeDoingPlan(proj);
  const id = builtTask(proj, { plan_step: "s1" });
  const out = await ops.merge({ taskIds: [id], by: "OPUS" });
  assert.match(out, /plan step s1 → done/);
  assert.equal(planStatus(proj), "done");
});

test("advancePlan closes a step with one done scout and merged builds", () => {
  const proj = repo();
  writeDoingPlan(proj);
  plainTask(proj, { mode: "scout", plan_step: "s1", state: "done" });
  plainTask(proj, { plan_step: "s1", state: "merged" });
  plainTask(proj, { plan_step: "s1", state: "merged" });
  assert.match(C.advancePlan(proj, "s1", "merged"), /plan step s1 → done/);
  assert.equal(planStatus(proj), "done");
});

test("advancePlan counts a stopped, failed or discarded scout as finished", () => {
  for (const state of ["stopped", "failed", "discarded"]) {
    const proj = repo();
    writeDoingPlan(proj);
    plainTask(proj, { mode: "scout", plan_step: "s1", state });
    plainTask(proj, { plan_step: "s1", state: "merged" });
    assert.match(C.advancePlan(proj, "s1", "merged"), /plan step s1 → done/, `scout ${state}`);
    assert.equal(planStatus(proj), "done", `scout ${state}`);
  }
});

test("advancePlan does not close a step with a failed build task", () => {
  const proj = repo();
  writeDoingPlan(proj);
  plainTask(proj, { mode: "scout", plan_step: "s1", state: "done" });
  plainTask(proj, { plan_step: "s1", state: "failed" });
  assert.equal(C.advancePlan(proj, "s1", "merged"), "");
  assert.equal(planStatus(proj), "doing");
});

test("advancePlan does not close a step with a running or queued task", () => {
  for (const state of ["running", "queued", "starting"]) {
    const proj = repo();
    writeDoingPlan(proj);
    plainTask(proj, { mode: "scout", plan_step: "s1", state: "done" });
    plainTask(proj, { plan_step: "s1", state });
    assert.equal(C.advancePlan(proj, "s1", "merged"), "", `build ${state}`);
    assert.equal(planStatus(proj), "doing", `build ${state}`);
  }
  // A running scout alone also keeps its step open.
  const proj = repo();
  writeDoingPlan(proj);
  plainTask(proj, { mode: "scout", plan_step: "s1", state: "running" });
  assert.equal(C.advancePlan(proj, "s1", "merged"), "");
  assert.equal(planStatus(proj), "doing");
});

test("a scout settling as done closes its step when it is the last task", () => {
  const proj = repo();
  writeDoingPlan(proj);
  const scout = plainTask(proj, { mode: "scout", plan_step: "s1", state: "running" });
  plainTask(proj, { plan_step: "s1", state: "merged" });
  C.setMeta(scout, { cwd: proj, runStarted: C.now() });
  C.writeJSON(path.join(C.taskDir(scout), "done.json"), { summary: "findings", risks: "", artifacts: [] });
  fs.writeFileSync(path.join(C.taskDir(scout), "exit"), "0");
  C.settleExit(C.meta(scout));
  assert.equal(C.meta(scout).state, "done");
  assert.equal(planStatus(proj), "done");
});

test("a scout finishing first closes its step, a new build reopens it, and merging that build closes it again", async () => {
  const proj = repo();
  writeDoingPlan(proj);
  plainTask(proj, { mode: "scout", plan_step: "s1", state: "done" });
  assert.match(C.advancePlan(proj, "s1", "merged"), /plan step s1 → done/);
  assert.equal(planStatus(proj), "done");

  // The build task for this step is delegated afterwards; starting it (what
  // launch() calls advancePlan with) puts the step back to doing.
  const build = builtTask(proj, { plan_step: "s1" });
  assert.equal(C.advancePlan(proj, "s1", "start"), "plan step s1 → doing");
  assert.equal(planStatus(proj), "doing");
  const log = fs.readFileSync(C.LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const reopen = [...log].reverse().find((l) => l.kind === "plan_step" && /new task started in a done step/.test(l.text || ""));
  assert.ok(reopen, "the reopen is logged");

  const out = await ops.merge({ taskIds: [build], by: "OPUS" });
  assert.match(out, /plan step s1 → done/);
  assert.equal(planStatus(proj), "done");
});

test("a new task starting in a step set done by hand reopens it to doing", () => {
  const proj = repo();
  C.writePlan(proj, { goal: "g", steps: [{ id: "s1", title: "step s1", status: "done" }] });
  assert.equal(C.advancePlan(proj, "s1", "start"), "plan step s1 → doing");
  assert.equal(planStatus(proj), "doing");
  // Starting another task while doing changes nothing.
  assert.equal(C.advancePlan(proj, "s1", "start"), "");
  assert.equal(planStatus(proj), "doing");
});

test("note() on a done task saves the note and says when it found it finished", async () => {
  const proj = repo();
  const id = plainTask(proj, { state: "done" });
  const out = await ops.note({ task: id, text: "one more requirement", by: "OPUS" });
  assert.equal(out, `${id} finished before the note arrived (state done). The note is saved and goes to the builder with your next reply("${id}", ...). Reply now if it changes the work.`);
  assert.equal(C.peekNotes(id).length, 1, "peek does not drain the queue");
  assert.match(C.takeNotes(id), /one more requirement/);
  assert.equal(C.peekNotes(id).length, 0, "takeNotes drained it");
});

test("note() on a stopped task saves the note the same way", async () => {
  const proj = repo();
  const id = plainTask(proj, { state: "stopped" });
  const out = await ops.note({ task: id, text: "also do X", by: "USER" });
  assert.match(out, new RegExp(`finished before the note arrived \\(state stopped\\)`));
  assert.match(out, /The note is saved/);
  assert.match(C.takeNotes(id), /also do X/);
});

test("note() on a queued or starting task saves the note for its first prompt", async () => {
  for (const state of ["queued", "starting"]) {
    const proj = repo();
    const id = plainTask(proj, { state });
    const out = await ops.note({ task: id, text: "heads up", by: "USER" });
    assert.equal(out, `${id} has not started yet; the note is saved and goes into its first prompt.`);
    assert.match(C.takeNotes(id), /heads up/);
  }
});

test("note() on merged, discarded or failed tasks still throws and queues nothing", async () => {
  for (const state of ["merged", "discarded", "failed"]) {
    const proj = repo();
    const id = plainTask(proj, { state });
    await assert.rejects(() => ops.note({ task: id, text: "late", by: "OPUS" }),
      { message: `${id} is ${state}, not running. Use reply().` });
    assert.equal(C.peekNotes(id).length, 0, `${state} queued nothing`);
  }
});

test("peekNotes returns queued notes without draining them", () => {
  const proj = repo();
  const id = plainTask(proj, { state: "done" });
  C.addNote(id, "first", "note");
  C.addNote(id, "second", "reply");
  assert.deepEqual(C.peekNotes(id).map((x) => x.text), ["first", "second"]);
  assert.deepEqual(C.peekNotes(id).map((x) => x.text), ["first", "second"], "second peek is unchanged");
  assert.match(C.takeNotes(id), /first/);
  assert.equal(C.peekNotes(id).length, 0);
});

// result() is an MCP tool in src/server.js; drive it through a real client
// so the queued-notes line is checked where the planner actually sees it.
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
let client;
before(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER, "planner"], cwd: base, stderr: "ignore",
    env: { ...process.env, FOREMAN_HOME: process.env.FOREMAN_HOME, FOREMAN_OPENCODE: "/bin/true" },
  });
  client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
});
after(async () => { await client?.close(); fs.rmSync(base, { recursive: true, force: true }); });

test("result() warns about queued notes not yet sent (first 200 chars)", async () => {
  const proj = repo();
  const id = plainTask(proj, { mode: "scout", state: "done" });
  C.setMeta(id, { cwd: proj });
  C.writeJSON(path.join(C.taskDir(id), "done.json"), { summary: "findings", risks: "-", artifacts: [] });
  const long = "x".repeat(250);
  C.addNote(id, long, "note");
  const r = await client.callTool({ name: "result", arguments: { task_id: id } });
  const text = r.content.map((c) => c.text).join("\n");
  assert.match(text, new RegExp(`Queued note\\(s\\) not yet sent to the builder: ${"x".repeat(200)}\\. They go out with reply\\(\\)\\.`));
  assert.doesNotMatch(text, /x{201}/, "result shows at most the first 200 chars");
  assert.equal(C.peekNotes(id).length, 1, "result does not drain the queue");
});
