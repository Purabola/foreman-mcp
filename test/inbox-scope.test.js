// wait_any takes only its own project's events: two planners on one machine
// share ~/.foreman/inbox, and before this fix each one deleted the other's
// DONE events (found in the 2026-12-08 benchmark pilot).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");

function repo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], { cwd: dir });
  return fs.realpathSync(dir);
}

function task(home, id, project) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", state: "done", project }));
}

function event(home, id, taskId) {
  fs.mkdirSync(path.join(home, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(home, "inbox", `${id}.json`), JSON.stringify({ id, task: taskId, kind: "done", summary: `done ${taskId}` }));
}

test("wait_any takes its own project's events and leaves the others in the inbox", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-inbox-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const a = repo(path.join(base, "a"));
  const b = repo(path.join(base, "b"));
  task(home, "ta", a);
  task(home, "tb", b);
  event(home, "e1", "ta");
  event(home, "e2", "tb");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, "planner"],
    cwd: a,
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true" },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());

  const result = await client.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  const text = result.content.map((c) => c.text).join("\n");
  assert.match(text, /DONE ta/);
  assert.doesNotMatch(text, /tb/);
  assert.deepEqual(fs.readdirSync(path.join(home, "inbox")), ["e2.json"], "project b's event stays for its own planner");
});

// ── claims, cancellation and orphaned events ──

function planner(home, cwd, session = "") {
  const env = { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true" };
  if (session) env.CLAUDE_CODE_SESSION_ID = session; else delete env.CLAUDE_CODE_SESSION_ID;
  const client = new Client({ name: "test", version: "0" });
  return client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER, "planner"], cwd, env, stderr: "ignore" })).then(() => client);
}
const text = (r) => r.content.map((c) => c.text).join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function meta(home, id, fields) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", ...fields }));
}
function eventAt(home, id, taskId, t) {
  fs.mkdirSync(path.join(home, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(home, "inbox", `${id}.json`), JSON.stringify({ id, task: taskId, kind: "done", summary: `done ${taskId}`, t }));
}

test("a cancelled wait_any stops: it does not take events that arrive later", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-cancel-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const a = repo(path.join(base, "a"));
  meta(home, "trun", { state: "running", project: a, exitReported: false });
  const client = await planner(home, a);
  t.after(() => client.close());

  const ac = new AbortController();
  const call = client.callTool({ name: "wait_any", arguments: { timeout_s: 30 } }, undefined, { signal: ac.signal });
  await sleep(500);
  ac.abort();
  await assert.rejects(call);
  await sleep(200);
  eventAt(home, "e9", "trun", new Date().toISOString());
  await sleep(3500); // two loop turns of the old code
  assert.deepEqual(fs.readdirSync(path.join(home, "inbox")), ["e9.json"], "the event waits for the next call");
  const r = await client.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  assert.match(text(r), /DONE trun/);
  assert.deepEqual(fs.readdirSync(path.join(home, "inbox")), []);
});

test("an event left by an ended planner session goes to another planner of the project after a minute", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-orphan-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const a = repo(path.join(base, "a"));
  meta(home, "told", { state: "done", project: a, plannerSession: "ses_A" });
  meta(home, "tnew", { state: "done", project: a, plannerSession: "ses_A" });
  eventAt(home, "e1", "told", new Date(Date.now() - 2 * 60_000).toISOString());
  eventAt(home, "e2", "tnew", new Date().toISOString());
  const client = await planner(home, a, "ses_B");
  t.after(() => client.close());
  const r = await client.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  assert.match(text(r), /DONE told/);
  assert.doesNotMatch(text(r), /tnew/);
  assert.deepEqual(fs.readdirSync(path.join(home, "inbox")), ["e2.json"], "a fresh event stays for session A");

  // While session A's plugin owns the project, its old events stay for it.
  const key = crypto.createHash("sha1").update(a).digest("hex").slice(0, 12);
  fs.mkdirSync(path.join(home, "owners"), { recursive: true });
  fs.writeFileSync(path.join(home, "owners", `${key}.json`), JSON.stringify({ session: "ses_A", at: new Date().toISOString() }));
  meta(home, "tlive", { state: "done", project: a, plannerSession: "ses_A" });
  eventAt(home, "e3", "tlive", new Date(Date.now() - 2 * 60_000).toISOString());
  await client.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  assert.deepEqual(fs.readdirSync(path.join(home, "inbox")).sort(), ["e2.json", "e3.json"]);
});

test("a planner session that is alive but busy keeps its old events: another planner's wait_any leaves them", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-busy-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const a = repo(path.join(base, "a"));
  // Session A's MCP server runs (it writes its heartbeat) but A is busy, not in wait_any.
  const clientA = await planner(home, a, "ses_A");
  t.after(() => clientA.close());
  meta(home, "tbusy", { state: "done", project: a, plannerSession: "ses_A" });
  eventAt(home, "e1", "tbusy", new Date(Date.now() - 10 * 60_000).toISOString());
  const clientB = await planner(home, a, "ses_B");
  t.after(() => clientB.close());
  const r = await clientB.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  assert.doesNotMatch(text(r), /DONE tbusy/);
  assert.deepEqual(fs.readdirSync(path.join(home, "inbox")), ["e1.json"], "the event stays for session A");
  // A reads its own event at once, however old.
  const ra = await clientA.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  assert.match(text(ra), /DONE tbusy/);
  // Once A's server is gone, its later events go to B after the debounce.
  await clientA.close();
  await sleep(300);
  eventAt(home, "e2", "tbusy", new Date(Date.now() - 2 * 60_000).toISOString());
  const rb = await clientB.callTool({ name: "wait_any", arguments: { timeout_s: 1 } });
  assert.match(text(rb), /DONE tbusy/);
});
