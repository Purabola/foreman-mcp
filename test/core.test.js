// Tests for src/core.js: how the OpenCode CLI is resolved and what a builder
// exit does. No real builder ever runs: FOREMAN_OPENCODE points at a tiny shell
// script that records how it was called and exits at once.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Point foreman at a fresh home before the import: core.js fixes its paths then.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-core-home-"));
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";

const C = await import("../src/core.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${label}`);
}

// A build task runs only inside <project>/.foreman/wt/ on its own branch, so
// the default task gets such a folder (not a git checkout: nothing commits).
function makeTask(id, meta = {}) {
  const dir = C.taskDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const wt = path.join(home, ".foreman", "wt", id);
  fs.mkdirSync(wt, { recursive: true });
  C.writeJSON(path.join(dir, "meta.json"), {
    id,
    title: `Task ${id}`,
    mode: "build",
    files: [],
    project: home,
    depends_on: [],
    session: `ses_${id}`,
    agent: "builder",
    created: new Date().toISOString(),
    state: "running",
    cwd: wt,
    branch: `foreman/${id}`,
    base: null,
    ...meta,
  });
  return dir;
}

function readLog() {
  let text = "";
  try { text = fs.readFileSync(C.LOG, "utf8"); } catch { return []; }
  return text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// A stand-in CLI: records its own path and arguments, then exits 0. Service
// checks report a running service, so runBuilder does not try to start one.
function fakeCli(name) {
  const file = path.join(home, name);
  fs.writeFileSync(file, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
printf '%s' "$0" > "$FOREMAN_EXIT.cli"
printf '%s' "$*" > "$FOREMAN_EXIT.argv"
`);
  fs.chmodSync(file, 0o755);
  return file;
}

// A CLI that models a stopped service: status says so until start is called.
function fakeServiceCli(name) {
  const file = path.join(home, name);
  fs.writeFileSync(file, `#!/bin/sh
if [ "$1" = "service" ]; then
  printf 'service %s\\n' "$2" >> "$FOREMAN_TEST_LOG"
  if [ "$2" = "status" ]; then
    if [ -f "$FOREMAN_TEST_UP" ]; then echo "http://127.0.0.1:1"; else echo "stopped"; fi
  elif [ "$2" = "start" ]; then
    : > "$FOREMAN_TEST_UP"
  fi
  exit 0
fi
printf 'run\\n' >> "$FOREMAN_TEST_LOG"
printf '%s' "$*" > "$FOREMAN_EXIT.argv"
`);
  fs.chmodSync(file, 0o755);
  return file;
}

test("the OpenCode CLI is resolved on every run, not once at import", async () => {
  const dir = makeTask("tresolve");
  const first = fakeCli("cli-a.sh");
  const second = fakeCli("cli-b.sh");
  assert.equal(typeof C.OPENCODE, "string", "the OPENCODE export is kept for compatibility");

  process.env.FOREMAN_OPENCODE = first;
  C.runBuilder("tresolve", "first run");
  await until(() => fs.existsSync(path.join(dir, "exit")), "the first run to finish");
  assert.equal(fs.readFileSync(path.join(dir, "exit.cli"), "utf8"), first);
  assert.equal(C.meta("tresolve").state, "running");

  // The CLI path changed (an OpenCode update): the next run must use the new one.
  process.env.FOREMAN_OPENCODE = second;
  fs.rmSync(path.join(dir, "exit.cli"), { force: true });
  C.runBuilder("tresolve", "second run");
  await until(() => fs.existsSync(path.join(dir, "exit.cli")), "the second run to start");
  assert.equal(fs.readFileSync(path.join(dir, "exit.cli"), "utf8"), second);
  await until(() => fs.existsSync(path.join(dir, "exit")), "the second run to finish");
});

test("a builder starts the OpenCode service before run when it is stopped", async () => {
  const cli = fakeServiceCli("cli-service.sh");
  const up = path.join(home, "service-up");
  const log = path.join(home, "service.log");
  fs.rmSync(up, { force: true });
  fs.rmSync(log, { force: true });
  process.env.FOREMAN_TEST_UP = up;
  process.env.FOREMAN_TEST_LOG = log;
  process.env.FOREMAN_OPENCODE = cli;
  const dir = makeTask("tservice");

  C.runBuilder("tservice", "go");
  await until(() => fs.existsSync(path.join(dir, "exit")), "the run to finish");

  assert.ok(fs.existsSync(up), "the service was started");
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(calls.slice(0, 3), ["service status", "service start", "service status"]);
  assert.ok(calls.includes("run"), "the builder run happened after the service was up");
  assert.match(fs.readFileSync(path.join(dir, "exit.argv"), "utf8"), /--session ses_tservice/);
  assert.match(
    fs.readFileSync(path.join(dir, "exit.argv"), "utf8"),
    /--thinking/,
    "reasoning parts reach events.jsonl only with --thinking",
  );
  delete process.env.FOREMAN_TEST_UP;
  delete process.env.FOREMAN_TEST_LOG;
});

test("ensureService leaves an already running service alone", () => {
  const cli = fakeServiceCli("cli-servicing.sh");
  const up = path.join(home, "service-up-2");
  const log = path.join(home, "service-2.log");
  fs.writeFileSync(up, "");
  fs.rmSync(log, { force: true });
  process.env.FOREMAN_TEST_UP = up;
  process.env.FOREMAN_TEST_LOG = log;
  process.env.FOREMAN_OPENCODE = cli;

  assert.equal(C.ensureService(), true);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["service status"]);
  delete process.env.FOREMAN_TEST_UP;
  delete process.env.FOREMAN_TEST_LOG;
});
// A finished run with no done.json: the exit file is there and events.jsonl
// holds an error. sweepExits is what the planner calls to notice it.
function dyingTask(id, message, meta = {}) {
  const dir = makeTask(id, meta);
  fs.writeFileSync(
    path.join(dir, "events.jsonl"),
    JSON.stringify({ type: "error", timestamp: Date.now(), error: { message } }) + "\n",
  );
  fs.rmSync(path.join(dir, "done.json"), { force: true });
  fs.writeFileSync(path.join(dir, "exit"), "1");
  return dir;
}

test("a network error restarts the task in the same session, at most twice", async () => {
  const cli = fakeCli("cli-retry.sh");
  process.env.FOREMAN_OPENCODE = cli;
  const dir = dyingTask("tnet", "Transport: ECONNRESET (socket connection was closed)");

  C.sweepExits();

  let m = C.meta("tnet");
  assert.equal(m.autoRetries, 1, "the retry is recorded in meta");
  assert.equal(m.state, "running", "the task runs again");
  assert.equal(m.exitReported, false);
  const retry = readLog().filter((l) => l.to === "tnet" && l.kind === "retry");
  assert.equal(retry.length, 1, "the retry is logged");
  assert.equal(retry[0].from, "FOREMAN");

  await until(() => fs.existsSync(path.join(dir, "exit")), "the restarted run to end");
  const argv = fs.readFileSync(path.join(dir, "exit.argv"), "utf8");
  assert.match(argv, /--session ses_tnet/, "the same session is continued");
  assert.match(argv, /cut off by a network error, not by anything you did/, "the builder is told what happened");

  // Same failure again: one more retry, then today's behaviour.
  C.sweepExits();
  m = C.meta("tnet");
  assert.equal(m.autoRetries, 2);
  assert.equal(m.state, "running");
  await until(() => fs.existsSync(path.join(dir, "exit")), "the second restarted run to end");

  C.sweepExits();
  m = C.meta("tnet");
  assert.equal(m.autoRetries, 2, "no third retry");
  assert.equal(m.state, "stopped");
  assert.equal(m.exitReported, true);
  assert.equal(readLog().filter((l) => l.to === "tnet" && l.kind === "retry").length, 2);
});

test("an exit without a network error keeps today's behaviour", async () => {
  process.env.FOREMAN_OPENCODE = "/bin/true";
  const dir = dyingTask("tplain", "Transport: something else broke");
  C.sweepExits();
  const m = C.meta("tplain");
  assert.equal(m.state, "stopped");
  assert.equal(m.autoRetries, undefined, "no retry is recorded");
  assert.equal(readLog().filter((l) => l.to === "tplain" && l.kind === "retry").length, 0);
  assert.ok(fs.existsSync(path.join(dir, "exit")));
});

test("a network error does not retry a task the architect stopped", async () => {
  process.env.FOREMAN_OPENCODE = "/bin/true";
  dyingTask("tstopped", "fetch failed", { stopReason: "stopped" });
  C.sweepExits();
  const m = C.meta("tstopped");
  assert.equal(m.state, "stopped");
  assert.equal(m.autoRetries, undefined);
});

test("a run that called done is never retried", async () => {
  process.env.FOREMAN_OPENCODE = "/bin/true";
  const dir = dyingTask("tdone", "ECONNRESET");
  fs.writeFileSync(path.join(dir, "done.json"), JSON.stringify({ summary: "finished" }));
  C.sweepExits();
  const m = C.meta("tdone");
  assert.equal(m.state, "done");
  assert.equal(m.autoRetries, undefined);
});
// ── the builder context cap ──
// OpenCode reads a project-level opencode.json for the directory a session runs
// in, so a builder's worktree carries one that lowers the model's window. It
// must never reach a commit.
function gitIn(cwd, ...args) {
  return C.git(cwd, ...args);
}

function gitProject(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `foreman-cap-${name}-`));
  gitIn(root, "init", "-q", ".");
  fs.writeFileSync(path.join(root, "README.md"), "probe\n");
  gitIn(root, "add", "-A");
  gitIn(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "one");
  return root;
}

test("the cap config names both builder routes and only their window", () => {
  const text = C.builderConfigText(400_000);
  const parsed = JSON.parse(text);
  assert.equal(parsed.providers["opencode-go"].models["deepseek-v4.1-flash"].limit.context, 400_000);
  assert.deepEqual(Object.keys(parsed.providers["opencode-go"].models["deepseek-v4.1-flash"]), ["limit"]);
  assert.deepEqual(Object.keys(parsed.providers.deepseek.models["deepseek-flash"]), ["limit"]);
  assert.equal(parsed.providers.meta.models["muse-ember-1.1"].limit.context, 400_000, "the default Muse Ember route is capped too");
  assert.equal(C.BUILDER_CONTEXT, 400_000, "400k by default");
});

test("an older foreman cap file in the worktree is rewritten; a foreign one is kept", () => {
  const root = gitProject("rewrite");
  const wt = path.join(root, "wt", "w2");
  gitIn(root, "worktree", "add", "-q", "-b", "foreman/w2", wt);
  makeTask("tcap4", { project: root, cwd: wt, branch: "foreman/w2", base: "HEAD" });
  const file = path.join(wt, C.BUILDER_CONFIG);
  C.ignoreBuilderConfig(wt);
  // What foreman wrote before Muse Ember was a route: two providers only.
  const old = JSON.stringify({ providers: {
    "opencode-go": { models: { "deepseek-v4.1-flash": { limit: { context: 400_000 } } } },
    deepseek: { models: { "deepseek-flash": { limit: { context: 400_000 } } } },
  } }, null, 2) + "\n";
  fs.writeFileSync(file, old);
  assert.equal(C.isForemanConfig(old), true);
  assert.equal(C.applyBuilderContextCap(C.meta("tcap4")), "capped");
  assert.equal(fs.readFileSync(file, "utf8"), C.builderConfigText(), "rewritten with every route");

  const foreign = '{"model":"x/y","providers":{}}\n';
  assert.equal(C.isForemanConfig(foreign), false);
  fs.writeFileSync(file, foreign);
  assert.equal(C.applyBuilderContextCap(C.meta("tcap4")), "other-file");
  assert.equal(fs.readFileSync(file, "utf8"), foreign, "a file that is not foreman's is kept");
});

test("a build task's worktree gets the cap and the file is git-excluded", () => {
  const root = gitProject("build");
  const wt = path.join(root, "wt", "w1");
  gitIn(root, "worktree", "add", "-q", "-b", "foreman/w1", wt);
  const id = "tcap1";
  makeTask(id, { project: root, cwd: wt, branch: "foreman/w1", base: "HEAD" });

  assert.equal(C.applyBuilderContextCap(C.meta(id)), "capped");
  const file = path.join(wt, C.BUILDER_CONFIG);
  assert.equal(fs.readFileSync(file, "utf8"), C.builderConfigText());
  assert.equal(C.excludedFromCommit(wt), true, "the file is in the checkout's exclude");

  // commitWorktree stages everything; the generated config stays out.
  C.commitWorktree(id);
  const committed = gitIn(wt, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  assert.deepEqual(committed.includes(C.BUILDER_CONFIG), false, `committed: ${committed.join(",")}`);

  // A second run reuses the same file without touching anything else.
  assert.equal(C.applyBuilderContextCap(C.meta(id)), "capped");
  assert.equal(fs.readFileSync(file, "utf8"), C.builderConfigText());
});

test("a scout task in the main checkout is left alone", () => {
  const root = gitProject("scout");
  const id = "tcap2";
  makeTask(id, { project: root, cwd: root, mode: "scout" });
  assert.equal(C.applyBuilderContextCap(C.meta(id)), "not-build");
  assert.equal(fs.existsSync(path.join(root, C.BUILDER_CONFIG)), false);
});

test("a project with its own tracked opencode.json keeps it and gets no cap", () => {
  const root = gitProject("own");
  const own = '{"model":"orcarouter/x"}\n';
  fs.writeFileSync(path.join(root, C.BUILDER_CONFIG), own);
  gitIn(root, "add", "-A");
  gitIn(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "own config");
  const id = "tcap3";
  makeTask(id, { project: root, cwd: root });
  assert.equal(C.applyBuilderContextCap(C.meta(id)), "project-own");
  assert.equal(fs.readFileSync(path.join(root, C.BUILDER_CONFIG), "utf8"), own);
  const line = readLog().filter((l) => l.to === id && l.kind === "context").pop();
  assert.match(line.text, /no context cap: the project has its own opencode\.json/);
});
