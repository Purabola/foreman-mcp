// Tests for bench/collect.mjs on the recorded Ballast fixture root.
//
// The fixture is written by bench/fixtures/make-raw-ballast.mjs; every number
// below is a sum of its tables (tokens per message, steps per builder task), so
// a change in the generator or in the metric rule shows up as a failing assert.
// No network: the price table is the bench's own bench/prices.json.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.join(HERE, "..");
const COLLECT = path.join(BASE, "collect.mjs");
const FIXTURE = path.join(BASE, "fixtures", "ballast-root");
const SHUTTLE_FIXTURE = path.join(BASE, "fixtures", "root");
const MAKE = path.join(BASE, "fixtures", "make-raw-ballast.mjs");

const F1 = "20261203-100000-F-b1c2";
const C1 = "20261203-110000-C-c5d6";
const F2 = "20261203-120000-F-b3c4";
const C2 = "20261203-133000-C-c7d8";
const CAP_MS = 75 * 60_000;

function tempRoot(t, source = FIXTURE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ballast-collect-"));
  fs.cpSync(source, dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function collect(root, extra = [], { expectStatus = 0 } = {}) {
  const result = spawnSync(process.execPath, [COLLECT, "--root", root, ...extra], { encoding: "utf8" });
  assert.equal(result.status, expectStatus, `collect failed: ${result.stderr}`);
  return result;
}

function metricsOf(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, "runs", id, "metrics.json"), "utf8"));
}

function near(actual, expected, message, epsilon = 1e-9) {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) < epsilon,
    `${message}: expected ${expected}, got ${actual}`,
  );
}

function clearMetrics(root) {
  for (const dir of fs.readdirSync(path.join(root, "runs"))) {
    fs.rmSync(path.join(root, "runs", dir, "metrics.json"), { force: true });
  }
}

test("collect writes one metrics.json per Ballast run, each tagged ballast", (t) => {
  const root = tempRoot(t);
  const { stdout } = collect(root);
  for (const id of [F1, C1, F2, C2]) {
    assert.ok(stdout.includes(id), `stdout does not mention ${id}`);
    const m = metricsOf(root, id);
    assert.equal(m.task, "ballast");
    assert.equal(m.wall.capMs, CAP_MS, `${id} keeps the run's own 75-minute cap`);
  }
  // Without --task every run is collected, as before.
  assert.equal(stdout.trim().split("\n").length, 4);
});

test("the run that reached the 75-minute cap is flagged", (t) => {
  const root = tempRoot(t);
  collect(root);

  const capped = metricsOf(root, C2);
  assert.equal(capped.wall.ms, CAP_MS);
  assert.equal(capped.wall.capHit, true);
  assert.deepEqual(capped.flags, ["cap-hit", "no-final-result"]);

  // The others are inside the cap and carry no flag.
  assert.equal(metricsOf(root, C1).wall.ms, 68 * 60_000);
  assert.equal(metricsOf(root, C1).wall.capHit, false);
  assert.deepEqual(metricsOf(root, C1).flags, []);
  assert.equal(metricsOf(root, F1).wall.capHit, false);
  assert.deepEqual(metricsOf(root, F1).flags, []);
});

test("F run: wall time, opus and builder tokens, limits and cost", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, F1);

  assert.equal(m.id, F1);
  assert.equal(m.arm, "F");
  assert.equal(m.pilot, false);
  assert.equal(m.wall.ms, 38 * 60_000);
  assert.equal(m.wall.nudges, 1);

  // 40 messages whose per-call tokens are twice the Shuttle F1 shape:
  // input 4 x 40 + 1,600 x 5, output 1,300 + 70i, cache read 50k + 4.4k,
  // cache write 11,800 + 3,000 every fifth call.
  assert.equal(m.opus.calls, 40);
  assert.deepEqual(m.opus.tokens, { input: 8_160, output: 109_400, cacheRead: 5_432_000, cacheWrite: 496_000 });

  assert.equal(m.builders.kind, "deepseek");
  assert.equal(m.builders.count, 3);
  assert.equal(m.builders.peakConcurrency, 3);
  assert.equal(m.builders.questions, 1);
  assert.equal(m.builders.retries, 0);
  assert.deepEqual(m.builders.tokens, {
    input: 36_480,
    output: 364_800,
    reasoning: 182_400,
    cacheRead: 14_492_800,
    cacheWrite: 0,
  });

  assert.deepEqual(m.limits.claude.fiveHour, { before: 44, after: 55, delta: 11 });
  assert.deepEqual(m.limits.go.rolling, { before: 30, after: 41, delta: 11 });

  // $4 / $20 / $0.20 per Mtok, 1-hour cache writes at $8.
  near(m.opus.costUsd, 7.27504, "opus cost");
  near(m.totals.costUsd, 7.6523104, "total cost");
});

test("C run: subagent tokens and the modelUsage cross-check", (t) => {
  const root = tempRoot(t);
  collect(root);
  const m = metricsOf(root, C1);

  assert.equal(m.arm, "C");
  assert.equal(m.wall.ms, 68 * 60_000);
  assert.deepEqual(m.opus.tokens, { input: 10_120, output: 79_500, cacheRead: 3_462_000, cacheWrite: 312_000 });

  // Three transcripts of 44, 38 and 34 messages, each written twice per
  // message and therefore deduplicated.
  assert.equal(m.builders.count, 4);
  assert.equal(m.builders.peakConcurrency, 3);
  assert.deepEqual(m.builders.tokens, {
    input: 464,
    output: 487_200,
    reasoning: 0,
    cacheRead: 12_154_000,
    cacheWrite: 974_400,
  });
  assert.equal(m.builders.modelUsageCrossCheck.match, true);
  near(m.totals.costUsd, 24.790736, "total cost");

  const capped = metricsOf(root, C2);
  assert.equal(capped.builders.modelUsageCrossCheck.match, null, "no final result, no modelUsage");
  assert.equal(capped.opus.costUsdReported, null);
});

test("the fixture carries about twice the Shuttle fixture's tokens", (t) => {
  const ballastRoot = tempRoot(t);
  const shuttleRoot = tempRoot(t, SHUTTLE_FIXTURE);
  collect(ballastRoot);
  collect(shuttleRoot);

  // Both fixtures' first F run use the same per-message shape, so the whole
  // token count doubles; input is 4 tokens a call in both, with a different
  // number of uncached blocks.
  const ballast = metricsOf(ballastRoot, F1).opus.tokens;
  const shuttle = metricsOf(shuttleRoot, "20261201-100000-F-a1b2").opus.tokens;
  for (const key of ["output", "cacheRead", "cacheWrite"]) {
    near(ballast[key] / shuttle[key], 2, `${key} is about 2x the Shuttle fixture`, 0.02);
  }
  near(ballast.input / shuttle.input, 2, "input is about 2x the Shuttle fixture", 0.02);
});

test("--task narrows the run list, and an unknown task is an error", (t) => {
  const root = tempRoot(t);
  clearMetrics(root);

  // Only --task ballast collects this root.
  const ballast = collect(root, ["--task", "ballast"]);
  assert.equal(ballast.stdout.trim().split("\n").length, 4);
  for (const id of [F1, C1, F2, C2]) assert.ok(fs.existsSync(path.join(root, "runs", id, "metrics.json")));

  // A Shuttle report over the same root has nothing to collect.
  clearMetrics(root);
  const shuttle = collect(root, ["--task", "shuttle"]);
  assert.match(shuttle.stdout, /no shuttle runs to collect/);
  for (const id of [F1, C1, F2, C2]) {
    assert.ok(!fs.existsSync(path.join(root, "runs", id, "metrics.json")), `collected ${id} for shuttle`);
  }

  const bad = spawnSync(process.execPath, [COLLECT, "--root", root, "--task", "blst"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown task blst; use shuttle or ballast/);
});

test("make-raw-ballast is deterministic and writes only its own folder", (t) => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), "ballast-make-a-"));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), "ballast-make-b-"));
  t.after(() => {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  });
  // A file the generator must not touch.
  fs.mkdirSync(path.join(first, "runs", "20260101-000000-F-zzzz", "raw"), { recursive: true });
  fs.writeFileSync(path.join(first, "runs", "20260101-000000-F-zzzz", "raw", "keep.txt"), "keep\n");

  for (const dir of [first, second]) {
    const result = spawnSync(process.execPath, [MAKE, "--out", dir], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fs.readFileSync(path.join(first, "runs", "20260101-000000-F-zzzz", "raw", "keep.txt"), "utf8"), "keep\n");

  const files = (dir) =>
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath ?? entry.path, entry.name)))
      .filter((name) => !name.includes("20260101-000000-F-zzzz"))
      .sort();
  assert.deepEqual(files(first), files(second), "same file list");
  for (const name of files(first)) {
    assert.deepEqual(fs.readFileSync(path.join(first, name)), fs.readFileSync(path.join(second, name)), name);
  }
  // And the committed fixture is what the generator writes.
  assert.deepEqual(files(first), files(FIXTURE));
  for (const name of files(first)) {
    assert.deepEqual(fs.readFileSync(path.join(first, name)), fs.readFileSync(path.join(FIXTURE, name)), name);
  }
});
