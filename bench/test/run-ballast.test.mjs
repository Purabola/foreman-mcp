// Offline tests for the --task flag in bench/run.mjs and bench/schedule.mjs:
// Ballast's prompt, cap, start repo, lock targets and state file, and the one
// guarantee that matters most, that Shuttle's dry run is unchanged. No real
// claude, no Ballast pieces: the CLI is bench/test/fake-claude.mjs and both
// start repos are temp fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { promptFor } from "../lib/arms.mjs";
import { getTask } from "../lib/tasks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, "..");
const RUN = path.join(BENCH, "run.mjs");
const SCHEDULE = path.join(BENCH, "schedule.mjs");
const FAKE = path.join(HERE, "fake-claude.mjs");

fs.chmodSync(FAKE, 0o755);

const SKILLS = "foreman,antialgorithm,antislop-design,ste80-humanizer";
const BALLAST = getTask("ballast");
const SHUTTLE = getTask("shuttle");

function writePackage(dir, name) {
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { test: 'node -e "process.exit(Number(process.env.BENCH_FAKE_SMOKE_FAIL || 0))"' },
    }),
  );
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-ballast-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        foreman: { command: "node", args: ["server.js"], env: {} },
        "shared-memory": { command: "node", args: ["memory.js"] },
      },
    }),
  );
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({}));

  // The Ballast start repo: a spec, a fake dependency tree and a smoke test.
  const ballastTask = path.join(dir, "ballast-task");
  fs.mkdirSync(path.join(ballastTask, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(ballastTask, "node_modules", ".keep"), "");
  fs.writeFileSync(path.join(ballastTask, ".gitignore"), "node_modules/\ndist/\n");
  fs.writeFileSync(path.join(ballastTask, "SPEC.md"), "# Ballast\n");
  writePackage(ballastTask, "fake-ballast-task");

  // A stand-in for the Shuttle start repo, so the unchanged-dry-run check does
  // not read the real bench/task.
  const shuttleTask = path.join(dir, "shuttle-task");
  fs.mkdirSync(path.join(shuttleTask, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(shuttleTask, "node_modules", ".keep"), "");
  fs.writeFileSync(path.join(shuttleTask, ".gitignore"), "node_modules/\ndist/\n");
  fs.writeFileSync(path.join(shuttleTask, "GAME.md"), "# Shuttle\n");
  writePackage(shuttleTask, "fake-shuttle-task");

  const stretchFile = path.join(dir, "GAME-stretch.md");
  fs.writeFileSync(stretchFile, "# Stretch\n");

  // The installed suites, each in the folder whose parent is locked during a run.
  const installed = path.join(dir, ".foreman-bench");
  const hidden = path.join(installed, "hidden");
  const ballastHidden = path.join(installed, "hidden-ballast");
  fs.mkdirSync(hidden, { recursive: true });
  fs.mkdirSync(ballastHidden, { recursive: true });

  const root = path.join(dir, "root");
  fs.mkdirSync(root, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    FOREMAN_HOME: path.join(home, ".foreman"),
    BENCH_ROOT: root,
    BENCH_TASK_DIR: shuttleTask,
    BENCH_STRETCH_FILE: stretchFile,
    BENCH_HIDDEN_DIR: hidden,
    BENCH_BALLAST_TASK_DIR: ballastTask,
    BENCH_HIDDEN_BALLAST_DIR: ballastHidden,
    BENCH_LOCK_REPO: "0",
    BENCH_CLAUDE_BIN: FAKE,
    BENCH_FAKE_SMOKE_FAIL: "0",
    FOREMAN_OPUS_SKILLS: SKILLS,
    FOREMAN_FAKE_SKILLS: SKILLS,
    FOREMAN_FAKE_ARGS: path.join(dir, "fake-args.jsonl"),
    FOREMAN_FAKE_LOG: path.join(dir, "fake-stdin.jsonl"),
    FOREMAN_FAKE_MODE: "finish",
    FOREMAN_FAKE_FIVE_HOUR: "0.04",
  };
  delete env.FOREMAN_MAX_PARALLEL;

  return { dir, home, root, env, ballastTask, shuttleTask, hidden, ballastHidden };
}

function runCli(script, args, env, timeout = 120_000) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env, cwd: BENCH, timeout });
  if (result.error) throw result.error;
  return result;
}

function runDirs(root) {
  try {
    return fs
      .readdirSync(path.join(root, "runs"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, "runs", entry.name));
  } catch {
    return [];
  }
}

function onlyRunDir(root) {
  const dirs = runDirs(root);
  assert.equal(dirs.length, 1, `expected one run dir, got ${dirs.join(", ")}`);
  return dirs[0];
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// The Ballast answers live in the repo, and lockTargets lists only paths that
// exist, so the check needs the folders. Empty folders this test makes are
// removed again; a real suite that appeared meanwhile is never touched (rmdir
// refuses a non-empty folder).
function ensureBallastRepoDirs(t) {
  const base = path.dirname(BALLAST.taskDir);
  const dirs = ["hidden", "reference", "mutants"].map((name) => path.join(base, name));
  const created = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      created.push(dir);
    }
  }
  t.after(() => {
    for (const dir of created.reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        /* has content now: not ours to remove */
      }
    }
    for (const dir of [base, path.join(BENCH, "tasks")]) {
      try {
        fs.rmdirSync(dir);
      } catch {
        /* not empty or already gone */
      }
    }
  });
  return dirs;
}

// ── the dry run ──

test("a Ballast dry run prints its prompt, cap and task, and locks the Ballast answers", (t) => {
  const repoDirs = ensureBallastRepoDirs(t);
  for (const arm of ["F", "C"]) {
    const fixture = makeFixture(t);
    // The repo paths are off in the other tests; this one checks that a run of
    // either task locks them. A dry run changes no mode.
    const env = { ...fixture.env };
    delete env.BENCH_LOCK_REPO;

    const result = runCli(RUN, [arm, "--task", "ballast", "--dry-run"], env);
    assert.equal(result.status, 0, result.stderr);
    const out = result.stdout;

    assert.ok(out.includes(promptFor(arm, false, BALLAST)), `${arm}: the Ballast prompt is not printed`);
    assert.match(out, /task ballast/, "the dry run names the task");
    assert.ok(out.includes("75 min (4500000 ms)"), `${arm}: the cap is not Ballast's 75 minutes`);
    assert.ok(!out.includes("window.__game"), "the Shuttle spec text leaked into the prompt");

    const runDir = onlyRunDir(fixture.root);
    const raw = readJson(path.join(runDir, "raw", "run.json"));
    assert.equal(raw.task, "ballast");
    assert.equal(raw.capMs, 75 * 60_000);
    assert.equal(raw.prompt, promptFor(arm, false, BALLAST));

    // The start repo is Ballast's: SPEC.md, no GAME.md, and no stretch file.
    assert.ok(fs.existsSync(path.join(runDir, "ws", "SPEC.md")), `${arm}: SPEC.md is missing from the workspace`);
    assert.ok(!fs.existsSync(path.join(runDir, "ws", "GAME.md")), `${arm}: the Shuttle spec is in a Ballast workspace`);

    // Lock targets: both installed suites and the Ballast material in the repo.
    for (const target of [fixture.ballastHidden, fixture.hidden, ...repoDirs]) {
      assert.ok(out.includes(target), `${arm}: the dry run does not lock ${target}`);
    }

    // Deny rules: both installed hidden suites, so neither can be read.
    const settings = readJson(path.join(runDir, "config", "opus", "settings.json"));
    const deny = settings.permissions.deny;
    for (const dir of [fixture.ballastHidden, fixture.hidden]) {
      const rule = `Read(//${dir.replace(/^\/+/, "")}/**)`;
      assert.ok(deny.includes(rule), `${arm}: missing the deny rule for ${dir}`);
    }
  }
});

test("an explicit --cap-min still wins over the task cap", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--task", "ballast", "--cap-min", "5", "--dry-run"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("5 min (300000 ms)"), result.stdout);
  assert.equal(readJson(path.join(onlyRunDir(fixture.root), "raw", "run.json")).capMs, 5 * 60_000);
});

test("--task shuttle prints exactly what no --task prints", (t) => {
  // One fixture: the two dry runs must differ in nothing but their run ids.
  const fixture = makeFixture(t);
  const first = runCli(RUN, ["C", "--dry-run"], fixture.env);
  assert.equal(first.status, 0, first.stderr);
  const [plainDir] = runDirs(fixture.root);
  const second = runCli(RUN, ["C", "--task", "shuttle", "--dry-run"], fixture.env);
  assert.equal(second.status, 0, second.stderr);

  const normalize = (text) => text.replace(/(?:dry-)?\d{8}-\d{6}-[FC]-[a-z0-9]{4}/g, "<run-id>");
  assert.equal(normalize(second.stdout), normalize(first.stdout), "the shuttle dry run changed");

  const raw = readJson(path.join(plainDir, "raw", "run.json"));
  assert.equal(raw.task, "shuttle", "a run without --task is a shuttle run");
  assert.equal(raw.prompt, promptFor("C", false, SHUTTLE));
});

test("--task ballast with --stretch is a usage error with exit 2", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--task", "ballast", "--stretch", "--dry-run"], fixture.env);
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /--stretch is not available for the ballast task/);
  assert.deepEqual(runDirs(fixture.root), [], "nothing was started");
});

test("an unknown task fails with the shared message", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--task", "nope", "--dry-run"], fixture.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown task nope; use shuttle or ballast/);
  assert.deepEqual(runDirs(fixture.root), [], "nothing was started");
});

// ── a real run, end to end ──

test("a real Ballast run finishes and records the task", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--task", "ballast", "--cap-min", "1"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const raw = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(raw.task, "ballast");
  assert.equal(raw.exitCode, 0);
  assert.equal(raw.smokeChecks.length, 1, "one smoke check after the turn");
  assert.equal(raw.smokeChecks[0].passed, true, "npm test in the Ballast workspace passes");
  assert.equal(raw.nudges.length, 0);

  const stdin = fs
    .readFileSync(path.join(runDir, "raw", "stdin.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(stdin[0].kind, "prompt");
  assert.equal(stdin[0].message.content, promptFor("C", false, BALLAST));
  assert.ok(raw.locked.includes(path.join(fixture.dir, ".foreman-bench")), "the installed suites are locked during the run");
});

// ── the schedule ──

test("schedule --task ballast plans against schedule-ballast.json and judges with judge-code", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(SCHEDULE, ["pairs", "--n", "1", "--seed", "42", "--task", "ballast", "--dry-run"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /schedule pairs, task ballast/);
  assert.ok(out.includes(path.join(fixture.root, "schedule-ballast.json")), out);
  assert.match(out, /would run: node .*run\.mjs F --task ballast --root .*--cap-min 75/);
  assert.ok(out.includes("judge-code pair-01 --task ballast"), out);
  assert.ok(!out.includes("grade.mjs judge pair-01"), "a Ballast pair is not judged by screenshots");
  assert.ok(!fs.existsSync(path.join(fixture.root, "schedule-ballast.json")), "a dry run writes no state");
  assert.ok(!fs.existsSync(path.join(fixture.root, "schedule.json")), "the Shuttle state file stays untouched");
  assert.deepEqual(runDirs(fixture.root), [], "a dry run starts nothing");
});

test("a Ballast schedule records its runs in schedule-ballast.json only", (t) => {
  const fixture = makeFixture(t);
  // collect/grade and the code judge may not take --task yet; they only warn.
  const result = runCli(SCHEDULE, ["pilot", "--seed", "1", "--task", "ballast"], fixture.env, 170_000);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /bench: pilot done/);

  const file = path.join(fixture.root, "schedule-ballast.json");
  const state = readJson(file);
  assert.ok(state.pairs[0].runs.F && state.pairs[0].runs.C, "both runs are recorded after the children ended");
  assert.ok(!fs.existsSync(path.join(fixture.root, "schedule.json")), "Shuttle keeps its own state file");
  for (const id of Object.values(state.pairs[0].runs)) {
    const raw = readJson(path.join(fixture.root, "runs", id, "raw", "run.json"));
    assert.equal(raw.task, "ballast");
    assert.equal(raw.capMs, 75 * 60_000, "the schedule runs Ballast with its own cap");
  }
});
