// Tests for per-task builder effort, time budgets (max_minutes), the cleared
// "waiting for architect" label and the API-equivalent cost (src/core.js,
// src/ops.js). No real builder runs.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-fixbudget-")));
process.env.FOREMAN_HOME = path.join(base, "home");
delete process.env.FOREMAN_MODEL;
delete process.env.FOREMAN_BUILDER_VARIANT;

// Records its arguments and exits; `api` calls (session.interrupt) succeed.
const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 0; fi
printf '%s' "$*" > "$FOREMAN_EXIT.argv"
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
const ops = await import("../src/ops.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(25); }
  assert.fail(`timed out waiting for ${label}`);
}
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
const inboxFor = (id) => fs.readdirSync(C.INBOX).map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => e?.task === id);
const task = (fields = {}) => C.createTask({ title: "t", spec: "x", project: base, depends_on: ["tnever"], ...fields });

// A detached process standing in for a running builder (its own group, like
// the real one, so the stop path's group kill reaches it).
function fakeBuilder() {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore", cwd: base });
  child.unref();
  return child.pid;
}

function writeEvents(id, lines) {
  fs.writeFileSync(path.join(C.taskDir(id), "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

// A builder question on task id, as ask_architect writes it (answer() needs one).
function ask(id, qid) {
  fs.mkdirSync(path.join(C.taskDir(id), "questions"), { recursive: true });
  C.writeJSON(path.join(C.taskDir(id), "questions", `${qid}.json`), { question: "?", options: [], my_default: "a", t: C.now() });
}

test("answer() replaces the 'waiting for architect' label", async () => {
  const id = task();
  C.setMeta(id, { progress: `${ops.WAITING_LABEL}which colour?` });
  ask(id, "q1");
  await ops.answer({ task: id, questionId: "q1", text: "green", by: "OPUS" });
  assert.equal(C.meta(id).progress, "answered: continuing");

  C.setMeta(id, { progress: "writing tests" });
  ask(id, "q2");
  await ops.answer({ task: id, questionId: "q2", text: "ok", by: "OPUS" });
  assert.equal(C.meta(id).progress, "writing tests", "other progress text is left alone");
});

test("API-equivalent cost uses BUILDER_PRICES and bills reasoning as output", () => {
  assert.deepEqual(C.BUILDER_PRICES, { input: 0.15, output: 0.60, cacheRead: 0.003, cacheWrite: 0 });
  const tokens = { input: 100_000, output: 20_000, reasoning: 10_000, cacheRead: 1_000_000, cacheWrite: 5_000 };
  // 0.015 input + 0.018 output and reasoning + 0.003 cache read + 0 cache write
  assert.equal(C.apiCost(tokens).toFixed(4), "0.0360");
  assert.equal(C.costText({ cost: 0, tokens }), "$0.0000 (Go plan; ≈$0.0360 at API prices)");
  assert.equal(C.costText({ cost: 0.5, tokens }), "$0.5000", "a reported cost is shown as is");
  assert.equal(C.costText({ cost: 0, tokens: { input: 0, output: 0 } }), "$0.0000", "no tokens, no estimate");

  const id = task();
  writeEvents(id, [
    { type: "step_finish", part: { cost: 0, tokens: { input: 50_000, output: 10_000, reasoning: 5_000, cache: { read: 500_000, write: 0 } } } },
    { type: "step_finish", part: { cost: 0, tokens: { input: 50_000, output: 10_000, reasoning: 5_000, cache: { read: 500_000, write: 0 } } } },
  ]);
  const ev = C.events(id);
  assert.deepEqual(ev.tokens, { input: 100_000, output: 20_000, reasoning: 10_000, cacheRead: 1_000_000, cacheWrite: 0 });
  assert.equal(C.costText(ev), "$0.0000 (Go plan; ≈$0.0360 at API prices)");
});

test("a task's effort picks the model variant; without one the default pin applies", async () => {
  assert.equal(C.builderModel(Date.UTC(2026, 11, 9, 12), "max"), `${C.ROUTES.deepseek}#high`, "max runs as high (EFFORT_CAP)");
  assert.equal(C.EFFORT_CAP, "high");
  assert.equal(C.cappedEffort("max", "max"), "max", "FOREMAN_EFFORT_CAP=max lets max through");
  assert.equal(C.cappedEffort("low"), "low");
  assert.equal(C.cappedEffort(null), null);
  assert.equal(C.builderModel(Date.now(), null, "meta/muse-ember-1.1#max"), "meta/muse-ember-1.1#max", "a pinned variant is kept when the task has no effort");
  assert.throws(() => task({ effort: "extreme" }), /effort must be one of low, high, max/);

  const run = async (id) => {
    C.setMeta(id, { cwd: base, state: "queued" });
    C.runBuilder(id, "go");
    await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), `${id}'s run`);
    C.setMeta(id, { state: "stopped", exitReported: true }); // keep later sweeps away from it
    return fs.readFileSync(path.join(C.taskDir(id), "exit.argv"), "utf8");
  };
  const low = task({ effort: "low", mode: "scout" });
  assert.equal(C.meta(low).effort, "low");
  assert.match(await run(low), /-m [^ ]+#low /);

  const plain = task({ mode: "scout" });
  assert.equal(C.meta(plain).effort, null);
  assert.match(await run(plain), /-m [^ ]+#high /, "BUILDER_VARIANT by default");

  process.env.FOREMAN_MODEL = "opencode-go/deepseek-v4.1-flash";
  try {
    const max = task({ effort: "max", mode: "scout" });
    assert.match(await run(max), /-m opencode-go\/deepseek-v4\.1-flash#high /, "FOREMAN_MODEL keeps its model; the task's max runs as high");
  } finally { delete process.env.FOREMAN_MODEL; }
});

test("max_minutes defaults to 10 for scouts and to none for build tasks", () => {
  assert.equal(C.meta(task({ mode: "scout" })).max_minutes, 10);
  assert.equal(C.meta(task({ mode: "scout", max_minutes: 3 })).max_minutes, 3);
  assert.equal(C.meta(task({ mode: "build" })).max_minutes, null);
  assert.equal(C.meta(task({ mode: "build", max_minutes: 30 })).max_minutes, 30);
});

test("a scout past its time limit is stopped and its last text becomes a TIME LIMIT result", async () => {
  const id = task({ mode: "scout" });
  const pid = fakeBuilder();
  C.setMeta(id, { state: "running", cwd: base, pid, runStarted: minutesAgo(11), started: minutesAgo(11), exitReported: false });
  writeEvents(id, [
    { type: "text", part: { text: "first look" } },
    { type: "text", part: { text: "auth lives in src/auth.js" } },
  ]);

  C.sweepExits();
  const m = C.meta(id);
  assert.equal(m.state, "done");
  assert.equal(m.exitReported, true);
  assert.match(m.stopReason, /time limit \(10 min\)/);
  const done = C.readJSON(path.join(C.taskDir(id), "done.json"));
  assert.equal(done.summary, "TIME LIMIT (10 min): partial findings — auth lives in src/auth.js");
  const evs = inboxFor(id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, "done");
  assert.equal(evs[0].summary, done.summary);
  await until(() => !C.pidAlive(pid), "the scout process to be killed");

  C.sweepExits();
  assert.equal(inboxFor(id).length, 1, "no second event");
  assert.equal(C.meta(id).state, "done");
});

test("a scout inside its limit keeps running", () => {
  const id = task({ mode: "scout" });
  const pid = fakeBuilder();
  try {
    C.setMeta(id, { state: "running", cwd: base, pid, runStarted: minutesAgo(2), progressAt: new Date().toISOString(), exitReported: false });
    C.sweepExits();
    assert.equal(C.meta(id).state, "running");
    assert.ok(C.pidAlive(pid));
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    C.setMeta(id, { state: "stopped", exitReported: true });
  }
});

test("a build task over its budget is not killed; the planner gets one event", () => {
  const id = task({ mode: "build", max_minutes: 30 });
  const pid = fakeBuilder();
  try {
    C.setMeta(id, { state: "running", cwd: base, pid, started: minutesAgo(31), runStarted: minutesAgo(31),
      progressAt: new Date().toISOString(), exitReported: false });
    C.sweepExits();
    C.sweepExits();
    const evs = inboxFor(id).filter((e) => /budget/.test(e.text || ""));
    assert.equal(evs.length, 1, "reported once");
    assert.equal(evs[0].kind, "stalled");
    assert.match(evs[0].text, /over its 30-minute budget/i);
    assert.equal(C.meta(id).state, "running");
    assert.ok(C.pidAlive(pid), "the builder keeps running");
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    C.setMeta(id, { state: "stopped", exitReported: true });
  }
});
