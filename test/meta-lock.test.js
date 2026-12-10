// setMeta under the per-task meta lock (tasks/<id>/meta.lock): concurrent
// patches from two processes lose no key, a stale lock is taken over, a
// missing task folder is still an error.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-metalock-")));
process.env.FOREMAN_HOME = path.join(base, "home");
delete process.env.FOREMAN_META_LOCK_STALE_MS;
const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "core.js");
const C = await import(pathToFileURL(CORE).href);
after(() => fs.rmSync(base, { recursive: true, force: true }));

function task(id) {
  const dir = C.taskDir(id);
  fs.mkdirSync(dir, { recursive: true });
  C.writeJSON(path.join(dir, "meta.json"), { id, title: id, mode: "build", state: "running", created: C.now() });
}

// A child process that patches `id` n times with keys <prefix>0..<prefix>n-1.
function patcher(id, prefix, n, env = {}) {
  const code = `const C = await import(${JSON.stringify(pathToFileURL(CORE).href)});
for (let i = 0; i < ${n}; i++) C.setMeta(${JSON.stringify(id)}, { [${JSON.stringify(prefix)} + i]: i, last: ${JSON.stringify(prefix)} });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  return new Promise((resolve, reject) => child.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`patcher ${prefix} exit ${c}: ${err}`)))));
}

test("two processes patching different keys of one task lose no key", async () => {
  task("t_race");
  const n = 200;
  await Promise.all([patcher("t_race", "a", n), patcher("t_race", "b", n)]);
  const m = C.meta("t_race");
  for (let i = 0; i < n; i++) {
    assert.equal(m[`a${i}`], i, `a${i} lost`);
    assert.equal(m[`b${i}`], i, `b${i} lost`);
  }
  assert.equal(m.title, "t_race");
  assert.ok(!fs.existsSync(path.join(C.taskDir("t_race"), "meta.lock")), "lock released");
});

test("a stale meta lock is taken over", () => {
  task("t_stale");
  const lock = path.join(C.taskDir("t_stale"), "meta.lock");
  // Our own (live) pid, but older than the 5 s stale timeout.
  fs.writeFileSync(lock, `${process.pid} abc`);
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(lock, old, old);
  const t0 = Date.now();
  const m = C.setMeta("t_stale", { stopReason: "x" });
  assert.equal(m.stopReason, "x");
  assert.equal(C.meta("t_stale").stopReason, "x");
  assert.ok(Date.now() - t0 < 1000, "no wait for a stale lock");
  assert.ok(!fs.existsSync(lock), "lock released");
  assert.deepEqual(fs.readdirSync(C.taskDir("t_stale")).filter((f) => f.endsWith(".stale")), []);
});

test("a lock of a dead holder is taken over at once", async () => {
  task("t_dead");
  const lock = path.join(C.taskDir("t_dead"), "meta.lock");
  const child = spawn(process.execPath, ["-e", "0"]);
  const pid = child.pid;
  await new Promise((r) => child.on("exit", r));
  fs.writeFileSync(lock, `${pid} abc`);
  const t0 = Date.now();
  C.setMeta("t_dead", { k: 1 });
  assert.equal(C.meta("t_dead").k, 1);
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(!fs.existsSync(lock));
});

test("a fresh lock of a live holder makes setMeta wait until it is stale", async () => {
  task("t_wait");
  const lock = path.join(C.taskDir("t_wait"), "meta.lock");
  fs.writeFileSync(lock, `${process.pid} held`); // the test process is alive
  const t0 = Date.now();
  await patcher("t_wait", "w", 1, { FOREMAN_META_LOCK_STALE_MS: "400" });
  const took = Date.now() - t0;
  assert.equal(C.meta("t_wait").w0, 0);
  assert.ok(took >= 350, `waited for the lock (${took} ms)`);
  assert.ok(!fs.existsSync(lock));
});

test("a missing task folder is still an unknown task, and nothing is made", () => {
  assert.throws(() => C.setMeta("t_missing", { a: 1 }), /unknown task t_missing/);
  assert.ok(!fs.existsSync(C.taskDir("t_missing")));
  // A folder without meta.json: also unknown, and no lock is left behind.
  fs.mkdirSync(C.taskDir("t_empty"), { recursive: true });
  assert.throws(() => C.setMeta("t_empty", { a: 1 }), /unknown task t_empty/);
  assert.deepEqual(fs.readdirSync(C.taskDir("t_empty")), []);
});
