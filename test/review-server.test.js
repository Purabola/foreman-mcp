// Visual review through the MCP faces (src/server.js): the builder's and the
// critic's done tool send nothing to the planner's inbox, board/status/wait_any
// show the task as "reviewing (round N/3)" and never list the critic, result
// shows the review history, delegate stores the kind fields.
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
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-review-srv-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
delete process.env.FOREMAN_MODEL;
delete process.env.FOREMAN_MAX_PARALLEL;

const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$FOREMAN_EXIT.runs"
# A critic stays alive a moment, so the test can give its verdict first.
case "$*" in *"--agent critic"*) sleep 3;; esac
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(25); }
  assert.fail(`timed out waiting for ${label}`);
}

async function face(role, cwd) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER, role], cwd,
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: cli }, stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).content.map((c) => c.text).join("\n");
  return { client, call };
}
const inboxFor = (id) => fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json"))
  .map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => e?.task === id);

test("visual review through the planner and builder tools", async (t) => {
  const proj = path.join(base, "proj");
  fs.mkdirSync(proj);
  sh(proj, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(proj, "a.txt"), "a\n");
  sh(proj, "add", "-A");
  sh(proj, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  const planner = await face("planner", proj);
  const builder = await face("builder", proj);
  t.after(() => { planner.client.close(); builder.client.close(); });

  const out = await planner.call("delegate", { title: "menu", spec: "Draw the menu.", files: ["a.txt"], kind: "ui", review_states: ["menu"], skills: ["robustness"] });
  const id = /(tmx[a-z0-9]+)/.exec(out)[1];
  const m = C.meta(id);
  assert.equal(m.kind, "ui");
  assert.deepEqual(m.skills, ["robustness", "ui-guidance"]);
  assert.deepEqual(m.review_states, ["menu"]);
  assert.equal(m.visual_review, true);
  await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), "builder run");

  fs.mkdirSync(path.join(m.cwd, ".foreman", "shots"), { recursive: true });
  fs.writeFileSync(path.join(m.cwd, ".foreman", "shots", "menu.png"), "png");
  const reply = await builder.call("done", { task_id: id, summary: "menu drawn", artifacts: [".foreman/shots/menu.png"] });
  assert.match(reply, /reviewer/);
  assert.equal(inboxFor(id).length, 0, "the builder's done does not reach the planner");

  const board = await planner.call("board", {});
  assert.match(board, new RegExp(`${id} reviewing \\[ui\\] menu — reviewing \\(round 1/3\\)`));
  const cid = C.meta(id).review.activeCritic;
  assert.ok(cid);
  assert.doesNotMatch(board, /crit_/);
  const status = await planner.call("status", {});
  assert.match(status, /reviewing \(round 1\/3\)/);
  assert.doesNotMatch(status, /crit_/);
  const waited = await planner.call("wait_any", { timeout_s: 1 });
  assert.match(waited, /Still running: .*reviewing \(round 1\/3\)/);

  await until(() => fs.existsSync(path.join(C.taskDir(cid), "exit.runs")), "critic run started");
  assert.match(await builder.call("done", { task_id: cid, summary: "VERDICT: PASS\n1. menu: hint text readable." }), /Verdict recorded/);
  assert.equal(inboxFor(id).length + inboxFor(cid).length, 0, "the critic's done does not reach the planner");

  const done = await planner.call("wait_any", { timeout_s: 10 });
  assert.match(done, new RegExp(`DONE ${id}`));
  assert.match(done, /VISUAL REVIEW \(Flash: PASS after 1 round\)/);
  assert.match(done, /Final check is yours/);
  const result = await planner.call("result", { task_id: id });
  assert.match(result, /Visual review: surfaced — VISUAL REVIEW \(Flash: PASS after 1 round\)/);
  assert.match(result, /round 1: PASS/);
  assert.ok(result.includes(`menu: ${path.join(m.cwd, ".foreman/shots/menu.png")}`));
});

function newRepo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  return dir;
}
const idOf = (out) => /(t[a-z0-9]{8,})/.exec(out)[1];

test("a render task's done reaches the planner at once, with its screenshots", async (t) => {
  const proj = newRepo("proj-render");
  const planner = await face("planner", proj);
  const builder = await face("builder", proj);
  t.after(() => { planner.client.close(); builder.client.close(); });
  const id = idOf(await planner.call("delegate", { title: "court", spec: "Draw the court.", kind: "render", review_states: ["court"] }));
  const m = C.meta(id);
  assert.equal(m.visual_review, false);
  assert.deepEqual(m.review_states, ["court"]);
  await until(() => fs.existsSync(path.join(C.taskDir(id), "exit")), "builder run");
  assert.match(fs.readFileSync(path.join(C.taskDir(id), "exit.runs"), "utf8"), /## Screenshots required/);
  const reply = await builder.call("done", { task_id: id, summary: "court drawn", artifacts: [".foreman/shots/court.png"] });
  assert.doesNotMatch(reply, /reviewer/);
  const ev = inboxFor(id);
  assert.equal(ev.length, 1, "DONE goes straight to the planner");
  assert.deepEqual(ev[0].artifacts, [".foreman/shots/court.png"]);
  assert.equal(C.meta(id).review, null);
});

test("wiring guard in delegate and delegate_batch", async (t) => {
  const proj = newRepo("proj-guard");
  const planner = await face("planner", proj);
  t.after(() => planner.client.close());
  const tools = (await planner.client.listTools()).tools;
  const shape = tools.find((x) => x.name === "delegate").inputSchema.properties;
  assert.ok(shape.kind.enum.includes("interface"));
  assert.match(shape.visual_review.description, /Put visual_review: true on the task that assembles the runnable app \(usually the wiring task\), with review_states for the whole app's screens; component tasks \(kind render\) only attach screenshots\./);
  assert.match(shape.needs_merged.description, /needs the merged code/);

  const iface = idOf(await planner.call("delegate", { title: "types", spec: "Write src/types.ts.", files: ["src/types.ts"], kind: "interface" }));
  assert.equal(C.meta(iface).effort, "low");
  const engine = idOf(await planner.call("delegate", { title: "engine", spec: "Write the engine.", files: ["src/engine.ts"], kind: "logic", depends_on: [iface] }));
  const renderer = idOf(await planner.call("delegate", { title: "renderer", spec: "Draw it.", files: ["src/render.ts"], kind: "render", depends_on: [iface] }));

  const before = C.allTasks().length;
  const res = await planner.client.callTool({ name: "delegate", arguments: { title: "main.ts", spec: "Wire it.", kind: "wiring", depends_on: [iface, engine, renderer] } });
  assert.equal(res.isError, true);
  const text = res.content[0].text;
  assert.match(text, /"main\.ts" waits for "engine" and "renderer" to be merged, so it cannot start until they finish\. Build it in parallel against the shared interfaces instead: depend only on the interface task \(kind "interface"\)/);
  assert.match(text, /set needs_merged: true/);
  assert.equal(C.allTasks().length, before, "nothing created");

  const ok1 = await planner.client.callTool({ name: "delegate", arguments: { title: "main.ts", spec: "Wire it.", kind: "wiring", visual_review: true, depends_on: [iface] } });
  assert.notEqual(ok1.isError, true, "interface deps are allowed");
  const wid = idOf(ok1.content[0].text);
  assert.equal(C.meta(wid).visual_review, true);
  assert.equal("needs_merged" in C.meta(wid), false);
  const ok2 = await planner.client.callTool({ name: "delegate", arguments: { title: "final pass", spec: "Polish.", kind: "wiring", depends_on: [engine], needs_merged: true } });
  assert.notEqual(ok2.isError, true, "needs_merged allows it");

  const n = C.allTasks().length;
  const batch = await planner.client.callTool({ name: "delegate_batch", arguments: { tasks: [
    { key: "types", title: "b types", spec: "s", kind: "interface" },
    { key: "eng", title: "b engine", spec: "s", kind: "logic", after: ["types"] },
    { key: "ren", title: "b renderer", spec: "s", kind: "render", after: ["types"] },
    { key: "hud", title: "b hud", spec: "s", kind: "ui", after: ["eng"] },
    { key: "main", title: "b main", spec: "s", kind: "wiring", after: ["types", "ren", engine] },
    { key: "ok", title: "b ok", spec: "s", kind: "wiring", after: ["types"] },
  ] } });
  assert.equal(batch.isError, true);
  const bt = batch.content[0].text;
  assert.match(bt, /Batch refused; no task was created\. Fix these 2 tasks/);
  assert.match(bt, /- "b hud" waits for "b engine" to be merged/);
  assert.match(bt, /- "b main" waits for "b renderer" and "engine" to be merged/);
  assert.doesNotMatch(bt, /"b ok" waits/);
  assert.equal(C.allTasks().length, n, "the whole batch was refused atomically");

  const fixed = await planner.client.callTool({ name: "delegate_batch", arguments: { tasks: [
    { key: "types", title: "c types", spec: "s", kind: "interface" },
    { key: "eng", title: "c engine", spec: "s", kind: "logic", after: ["types"] },
    { key: "main", title: "c main", spec: "s", kind: "wiring", visual_review: true, after: ["types"] },
    { key: "fin", title: "c final", spec: "s", kind: "wiring", after: ["eng", "main"], needs_merged: true },
  ] } });
  assert.notEqual(fixed.isError, true, fixed.content[0].text);
  assert.equal(C.allTasks().length, n + 4);
});
