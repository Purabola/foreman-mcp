// wait_any takes only its own project's events: two planners on one machine
// share ~/.foreman/inbox, and before this fix each one deleted the other's
// DONE events (found in the 2026-12-08 benchmark pilot).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
