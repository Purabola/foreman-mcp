// Tests for bench/lib/tasks.mjs: both task descriptors, the shared fields other
// harness parts read, and the lock path list. Paths are absolute; nothing here
// touches the real Ballast pieces, which are built in parallel.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TASK_NAMES, getTask, allLockPaths } from "../lib/tasks.mjs";
import { TASK as SHUTTLE_PROMPT } from "../lib/arms.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, "..");
const ROOT = path.resolve(BENCH, "..");

const BALLAST_PROMPT =
  "Build the program specified in SPEC.md in this repository. It is a TypeScript project on Node 26 with dependencies installed. SPEC.md is the full specification: follow its names, codes, numbers and protocols exactly. `npm test` runs the visible smoke test.";

// Run `fn` with an env var set (or deleted), restoring the old value after.
function withEnv(t, name, value, fn) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  return fn();
}

test("TASK_NAMES lists shuttle and ballast", () => {
  assert.deepEqual(TASK_NAMES, ["shuttle", "ballast"]);
});

test("getTask defaults to shuttle", () => {
  assert.equal(getTask().name, "shuttle");
  assert.equal(getTask(undefined).name, "shuttle");
});

test("unknown task names throw the shared message", () => {
  for (const bad of ["nope", "Shuttle", "", "ballast2"]) {
    assert.throws(() => getTask(bad), {
      message: `unknown task ${bad}; use shuttle or ballast`,
    });
  }
});

test("every descriptor has every field with the right type", () => {
  for (const name of TASK_NAMES) {
    const task = getTask(name);
    assert.equal(task.name, name);
    assert.equal(typeof task.label, "string");
    assert.ok(path.isAbsolute(task.taskDir), `${name}.taskDir is not absolute`);
    assert.ok(task.stretchFile === null || path.isAbsolute(task.stretchFile));
    assert.ok(task.specFile === "GAME.md" || task.specFile === "SPEC.md");
    assert.equal(typeof task.prompt, "string");
    assert.ok(task.prompt.length > 0);
    assert.equal(typeof task.capMin, "number");
    assert.equal(typeof task.hiddenDir, "function");
    assert.ok(path.isAbsolute(task.hiddenDir()), `${name}.hiddenDir() is not absolute`);
    assert.ok(path.isAbsolute(task.hiddenSource), `${name}.hiddenSource is not absolute`);
    assert.ok(path.isAbsolute(task.referenceDir), `${name}.referenceDir is not absolute`);
    assert.ok(task.mutantsDir === null || path.isAbsolute(task.mutantsDir));
    assert.ok(task.scheduleFile === "schedule.json" || task.scheduleFile === "schedule-ballast.json");
    assert.ok(task.judgeDir === "judge" || task.judgeDir === "judge-ballast");
    assert.equal(typeof task.playtest, "boolean");
    assert.ok(task.grade === "shuttle" || task.grade === "ballast");
    assert.ok(Array.isArray(task.docs));
    assert.equal(task.docs.length, 2);
    for (const doc of task.docs) assert.ok(path.isAbsolute(doc), `${name} doc ${doc} is not absolute`);
  }
});

test("shuttle keeps its current folders and settings", () => {
  const task = getTask("shuttle");
  assert.equal(task.label, "Shuttle");
  assert.equal(task.taskDir, path.join(BENCH, "task"));
  assert.equal(task.stretchFile, path.join(BENCH, "stretch", "GAME-stretch.md"));
  assert.equal(task.specFile, "GAME.md");
  assert.equal(task.prompt, SHUTTLE_PROMPT);
  assert.equal(task.capMin, 35);
  assert.equal(task.hiddenSource, path.join(BENCH, "hidden"));
  assert.equal(task.referenceDir, path.join(BENCH, "reference"));
  assert.equal(task.mutantsDir, null);
  assert.equal(task.scheduleFile, "schedule.json");
  assert.equal(task.judgeDir, "judge");
  assert.equal(task.playtest, true);
  assert.equal(task.grade, "shuttle");
  assert.deepEqual(task.docs, [
    path.join(ROOT, "docs", "benchmark.md"),
    path.join(ROOT, "docs", "benchmark-prompt.md"),
  ]);
});

test("ballast descriptor matches the design", () => {
  const task = getTask("ballast");
  assert.equal(task.label, "Ballast");
  assert.equal(task.taskDir, path.join(BENCH, "tasks", "ballast", "task"));
  assert.equal(task.stretchFile, null);
  assert.equal(task.specFile, "SPEC.md");
  assert.equal(task.prompt, BALLAST_PROMPT);
  assert.equal(task.capMin, 75);
  assert.equal(task.hiddenSource, path.join(BENCH, "tasks", "ballast", "hidden"));
  assert.equal(task.referenceDir, path.join(BENCH, "tasks", "ballast", "reference"));
  assert.equal(task.mutantsDir, path.join(BENCH, "tasks", "ballast", "mutants"));
  assert.equal(task.scheduleFile, "schedule-ballast.json");
  assert.equal(task.judgeDir, "judge-ballast");
  assert.equal(task.playtest, false);
  assert.equal(task.grade, "ballast");
  assert.deepEqual(task.docs, [
    path.join(ROOT, "docs", "benchmark-ballast.md"),
    path.join(ROOT, "docs", "benchmark-ballast-prompt.md"),
  ]);
});

test("the ballast prompt matches the design text exactly", () => {
  assert.equal(getTask("ballast").prompt, BALLAST_PROMPT);
});

test("hiddenDir defaults under ~/.foreman-bench", (t) => {
  withEnv(t, "BENCH_HIDDEN_DIR", undefined, () => {
    assert.equal(getTask("shuttle").hiddenDir(), path.join(os.homedir(), ".foreman-bench", "hidden"));
  });
  withEnv(t, "BENCH_HIDDEN_BALLAST_DIR", undefined, () => {
    assert.equal(getTask("ballast").hiddenDir(), path.join(os.homedir(), ".foreman-bench", "hidden-ballast"));
  });
});

test("hiddenDir honours its env var and reads it at call time", (t) => {
  withEnv(t, "BENCH_HIDDEN_DIR", "/tmp/fixture-hidden", () => {
    assert.equal(getTask("shuttle").hiddenDir(), "/tmp/fixture-hidden");
  });
  withEnv(t, "BENCH_HIDDEN_BALLAST_DIR", "/tmp/fixture-ballast-hidden", () => {
    assert.equal(getTask("ballast").hiddenDir(), "/tmp/fixture-ballast-hidden");
  });
  // Changing the env var between calls changes the answer: not cached at import.
  withEnv(t, "BENCH_HIDDEN_BALLAST_DIR", "/tmp/one", () => {
    assert.equal(getTask("ballast").hiddenDir(), "/tmp/one");
  });
  withEnv(t, "BENCH_HIDDEN_BALLAST_DIR", "/tmp/two", () => {
    assert.equal(getTask("ballast").hiddenDir(), "/tmp/two");
  });
});

test("hiddenDir expands a leading ~", (t) => {
  withEnv(t, "BENCH_HIDDEN_DIR", "~/bench-hidden", () => {
    assert.equal(getTask("shuttle").hiddenDir(), path.join(os.homedir(), "bench-hidden"));
  });
  withEnv(t, "BENCH_HIDDEN_BALLAST_DIR", "~", () => {
    assert.equal(getTask("ballast").hiddenDir(), os.homedir());
  });
});

test("empty env vars fall back to the default location", (t) => {
  withEnv(t, "BENCH_HIDDEN_DIR", "   ", () => {
    assert.equal(getTask("shuttle").hiddenDir(), path.join(os.homedir(), ".foreman-bench", "hidden"));
  });
});

test("allLockPaths covers both suites, sources, reference, mutants and docs", (t) => {
  withEnv(t, "BENCH_HIDDEN_DIR", undefined, () =>
    withEnv(t, "BENCH_HIDDEN_BALLAST_DIR", undefined, () => {
      const paths = allLockPaths();
      const wanted = [
        getTask("shuttle").hiddenDir(),
        getTask("ballast").hiddenDir(),
        path.join(BENCH, "hidden"),
        path.join(BENCH, "reference"),
        path.join(BENCH, "tasks", "ballast", "hidden"),
        path.join(BENCH, "tasks", "ballast", "reference"),
        path.join(BENCH, "tasks", "ballast", "mutants"),
        path.join(ROOT, "docs", "benchmark.md"),
        path.join(ROOT, "docs", "benchmark-prompt.md"),
        path.join(ROOT, "docs", "benchmark-ballast.md"),
        path.join(ROOT, "docs", "benchmark-ballast-prompt.md"),
      ];
      for (const p of wanted) assert.ok(paths.includes(p), `allLockPaths misses ${p}`);
      assert.equal(new Set(paths).size, paths.length, "allLockPaths has duplicates");
      for (const p of paths) assert.ok(path.isAbsolute(p), `${p} is not absolute`);
    }),
  );
});
