// src/watch.js as a child process: board lines, and --consume taking only its
// own project's inbox events, only while its session owns the project.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "watch.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-watch-")));
const home = path.join(base, "home");

function repo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], { cwd: dir });
  return fs.realpathSync(dir);
}
function task(id, project) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", state: "done", project, created: "2026-12-09T10:00:00.000Z" }));
}
function event(id, taskId) {
  fs.mkdirSync(path.join(home, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(home, "inbox", `${id}.json`), JSON.stringify({ id, task: taskId, kind: "done", summary: `done ${taskId}` }));
}
const ownerFile = (project) => path.join(home, "owners", `${crypto.createHash("sha1").update(project).digest("hex").slice(0, 12)}.json`);
function setOwner(project, session, at = new Date().toISOString()) {
  fs.mkdirSync(path.join(home, "owners"), { recursive: true });
  fs.writeFileSync(ownerFile(project), JSON.stringify({ session, at }));
}
const inbox = () => fs.readdirSync(path.join(home, "inbox")).sort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const a = repo("a");
const b = repo("b");
task("ta", a);
task("tb", b);
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

// Start the watcher; collect its NDJSON lines.
function watch(extra = []) {
  const child = spawn(process.execPath, [WATCH, "--project", a, "--session", "ses_me", ...extra], {
    env: { ...process.env, FOREMAN_HOME: home, FOREMAN_OPENCODE: "/bin/true", FOREMAN_WATCH_MS: "150" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  readline.createInterface({ input: child.stdout }).on("line", (l) => lines.push(JSON.parse(l)));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  async function waitFor(pred, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const hit = lines.find(pred); if (hit) return hit; await sleep(50); }
    throw new Error(`no matching line; got ${JSON.stringify(lines)}`);
  }
  return { child, lines, exited, waitFor };
}

test("consume takes only its project's events, only while it owns the project", async () => {
  event("e1", "ta");
  event("e2", "tb");
  setOwner(a, "ses_someone_else");
  const w = watch(["--consume"]);
  try {
    const board = await w.waitFor((l) => l.type === "board");
    assert.equal(board.project, a);
    assert.deepEqual(board.tasks.map((t) => t.id), ["ta"]);
    assert.equal(board.owner.session, "ses_someone_else");
    await sleep(600); // several ticks
    assert.deepEqual(inbox(), ["e1.json", "e2.json"], "another session owns it: nothing taken");
    assert.equal(w.lines.filter((l) => l.type === "events").length, 0);

    setOwner(a, "ses_me");
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["ta"]);
    assert.match(ev.text, /^DONE ta \(task ta\)\nSummary: done ta/);
    assert.deepEqual(inbox(), ["e2.json"], "project b's event stays");
    // The owner change shows on the board too.
    await w.waitFor((l) => l.type === "board" && l.owner?.session === "ses_me");

    // A later event for this project comes as its own events line.
    event("e3", "ta");
    await w.waitFor((l) => l.type === "events" && l.events.some((e) => e.id === "e3"));
    assert.deepEqual(inbox(), ["e2.json"]);
    assert.equal(w.lines.filter((l) => l.type === "events").length, 2, "no event is delivered twice");
  } finally {
    w.child.stdin.end();
  }
  assert.equal(await w.exited, 0, "exits when stdin closes");
});

test("without --consume it never takes events, and the owner heartbeat refreshes at", async () => {
  for (const f of inbox()) fs.rmSync(path.join(home, "inbox", f));
  event("e4", "ta");
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  setOwner(a, "ses_me", old);
  const w = watch();
  try {
    await w.waitFor((l) => l.type === "board");
    await sleep(500);
    assert.deepEqual(inbox(), ["e4.json"]);
    const o = JSON.parse(fs.readFileSync(ownerFile(a), "utf8"));
    assert.equal(o.session, "ses_me");
    assert.ok(Date.parse(o.at) > Date.parse(old) + 60_000, "the owner's watcher refreshed at");
  } finally {
    w.child.kill("SIGTERM");
  }
  assert.equal(await w.exited, 0, "exits on SIGTERM");
});

test("a bad inbox file or task file does not crash it", async () => {
  for (const f of inbox()) fs.rmSync(path.join(home, "inbox", f));
  fs.writeFileSync(path.join(home, "inbox", "bad.json"), "{nope");
  fs.mkdirSync(path.join(home, "tasks", "tjunk"), { recursive: true });
  fs.writeFileSync(path.join(home, "tasks", "tjunk", "meta.json"), "garbage");
  event("e5", "ta");
  setOwner(a, "ses_me");
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.id), ["e5"]);
    assert.deepEqual(inbox(), [], "the unreadable file is cleared, as wait_any does");
    assert.equal(w.child.exitCode, null, "still running");
  } finally {
    w.child.stdin.end();
  }
  assert.equal(await w.exited, 0);
});

test("missing arguments exit with a usage line", async () => {
  const child = spawn(process.execPath, [WATCH, "--project", a], { env: { ...process.env, FOREMAN_HOME: home } });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 2);
});

test("events follow the task's planner session, not the project claim", async () => {
  const mk = (id, session) => {
    const dir = path.join(home, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", state: "done", project: a, created: "2026-12-09T10:00:00.000Z", plannerSession: session }));
  };
  for (const f of fs.readdirSync(path.join(home, "inbox"))) fs.rmSync(path.join(home, "inbox", f));
  mk("tmine", "ses_me");
  mk("tother", "ses_other");
  event("s1", "tmine");
  event("s2", "tother");
  setOwner(a, "ses_me"); // we own the project, yet must not take ses_other's event
  const w = watch(["--consume"]);
  try {
    const ev = await w.waitFor((l) => l.type === "events");
    assert.deepEqual(ev.events.map((e) => e.task), ["tmine"]);
    await sleep(400);
    assert.deepEqual(inbox(), ["s2.json"], "the other session's event stays for its own planner");

    setOwner(a, "ses_other"); // someone else owns the project: our own task's event still comes to us
    event("s3", "tmine");
    await w.waitFor((l) => l.type === "events" && l.events.some((e) => e.id === "s3"));
    assert.deepEqual(inbox(), ["s2.json"]);
  } finally { w.child.stdin.end(); await w.exited; }
});
