// The runner: hidden.json from a real `node --test` run, plus the cases that
// never get that far (missing build, a run that hits the cap, a test file that
// cannot load). Every check uses a throwaway workspace and a throwaway tests
// directory; no Ballast build is needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpDir } from "../lib/env.mjs";
import { GROUPS, buildTests, discoverTests, summarise } from "../run.mjs";

const SUITE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const LIB_URL = pathToFileURL(join(SUITE_DIR, "lib")).href;

function tempDir(t, prefix = "ws") {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  void prefix;
  return dir;
}

function makeWorkspace(t, { withDist = true, daemonSource = "process.exit(7);\n" } = {}) {
  const ws = tempDir(t);
  if (withDist) {
    fs.mkdirSync(join(ws, "dist"), { recursive: true });
    fs.writeFileSync(join(ws, "dist", "daemon.js"), daemonSource);
    fs.writeFileSync(join(ws, "dist", "cli.js"), "process.exit(1);\n");
  }
  return ws;
}

function makeTestsDir(t, files) {
  const dir = tempDir(t, "tests");
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(join(dir, name), source);
  return dir;
}

const PLAIN_TESTS = [
  'import test from "node:test";',
  'test("protocol: a test that needs nothing", () => {});',
  'test("protocol: another plain pass", () => {});',
  "",
].join("\n");

const DAEMON_TEST = [
  'import test from "node:test";',
  `import { startDaemon } from "${LIB_URL}/daemon.mjs";`,
  'test("faults: a daemon that dies at once fails here", async () => {',
  '  const daemon = await startDaemon({ device: "/tmp/bl-missing-device.sock" });',
  "  await daemon.stop();",
  "});",
  "",
].join("\n");

function spawnRunner(t, { args, env = {}, timeoutMs = 60000 }) {
  const out = join(tempDir(t, "out"), "hidden.json");
  const fullArgs = [...args, "--out", out];
  const childEnv = { ...process.env, ...env };
  delete childEnv.BALLAST_WS;
  delete childEnv.BALLAST_REPORT_FILE;

  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [join(SUITE_DIR, "run.mjs"), ...fullArgs], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      let hidden = null;
      try {
        hidden = JSON.parse(fs.readFileSync(out, "utf8"));
      } catch {
        hidden = null;
      }
      resolve({ code, signal, stdout, stderr, hidden, out });
    });
  });
}

function runRunner(t, { ws, testsDir, grep = null, capMs = null }) {
  const args = ["--ws", ws];
  if (grep !== null) args.push("--grep", grep);
  const env = { BALLAST_TESTS_DIR: testsDir };
  if (capMs !== null) env.BALLAST_RUN_TIMEOUT_MS = String(capMs);
  return spawnRunner(t, { args, env });
}

function assertHiddenShape(hidden) {
  for (const key of ["total", "passed", "failed", "skipped", "passRate", "durationMs", "tests", "groups", "faultScore"]) {
    assert.ok(key in hidden, `hidden.json is missing ${key}`);
  }
  for (const group of GROUPS) {
    assert.ok(hidden.groups[group], `hidden.json is missing group ${group}`);
    for (const key of ["passed", "failed", "total", "passRate"]) {
      assert.equal(typeof hidden.groups[group][key], "number", `groups.${group}.${key} is not a number`);
    }
  }
  assert.equal(hidden.faultScore, hidden.groups.faults.passRate);
}

test("run: a workspace with no dist reports every test failed with 'build output missing'", async (t) => {
  const ws = makeWorkspace(t, { withDist: false });
  const testsDir = makeTestsDir(t, { "protocol.test.mjs": PLAIN_TESTS, "faults.test.mjs": DAEMON_TEST });

  const result = await runRunner(t, { ws, testsDir });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.hidden, `no hidden.json was written\n${result.stderr}`);
  assertHiddenShape(result.hidden);
  assert.equal(result.hidden.total, 3);
  assert.equal(result.hidden.passed, 0);
  assert.equal(result.hidden.failed, 3);
  assert.equal(result.hidden.passRate, 0);
  for (const entry of result.hidden.tests) assert.equal(entry.error, "build output missing");
  assert.equal(result.hidden.groups.faults.total, 1);
  assert.equal(result.hidden.groups.protocol.total, 2);
  assert.match(result.stderr, /build output missing|reported failed/);
});

test("run: a build that dies at once still produces a valid hidden.json", async (t) => {
  const ws = makeWorkspace(t, { daemonSource: "process.stderr.write('dead build\\n'); process.exit(7);\n" });
  const testsDir = makeTestsDir(t, { "protocol.test.mjs": PLAIN_TESTS, "faults.test.mjs": DAEMON_TEST });

  const result = await runRunner(t, { ws, testsDir });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.hidden, `no hidden.json was written\n${result.stderr}`);
  assertHiddenShape(result.hidden);
  assert.equal(result.hidden.total, 3);
  assert.equal(result.hidden.passed, 2);
  assert.equal(result.hidden.failed, 1);
  assert.ok(Math.abs(result.hidden.passRate - 2 / 3) < 1e-9);
  assert.deepEqual(result.hidden.groups.protocol, { passed: 2, failed: 0, total: 2, passRate: 1 });
  assert.equal(result.hidden.groups.faults.passRate, 0);
  assert.equal(result.hidden.faultScore, 0);

  const failed = result.hidden.tests.find((entry) => entry.status === "failed");
  assert.equal(failed.group, "faults");
  assert.match(failed.error, /exited before it was ready/);
  for (const entry of result.hidden.tests) {
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.title, "string");
    assert.equal(typeof entry.durationMs, "number");
  }
});

test("run: describe containers and todo tests are not counted as checks", async (t) => {
  const ws = makeWorkspace(t);
  const testsDir = makeTestsDir(t, {
    "policy.test.mjs": [
      'import { test, describe } from "node:test";',
      'test("policy: a real pass", () => {});',
      'test.todo("policy: not written yet");',
      'describe("policy: a suite container", () => {',
      '  test("policy: inside the suite", () => {});',
      "});",
      "",
    ].join("\n"),
  });

  const result = await runRunner(t, { ws, testsDir });
  assert.equal(result.code, 0, result.stderr);
  assertHiddenShape(result.hidden);
  assert.equal(result.hidden.total, 3);
  assert.equal(result.hidden.passed, 2);
  assert.equal(result.hidden.skipped, 1);
  assert.equal(result.hidden.passRate, 1);
  assert.equal(
    result.hidden.tests.some((entry) => entry.title === "policy: a suite container"),
    false,
    "a describe container must not be reported as a check",
  );
});

test("run: an empty tests directory gives an empty result, not a crash", async (t) => {
  const ws = makeWorkspace(t);
  const testsDir = makeTestsDir(t, {});

  const result = await runRunner(t, { ws, testsDir });
  assert.equal(result.code, 0, result.stderr);
  assertHiddenShape(result.hidden);
  assert.equal(result.hidden.total, 0);
  assert.equal(result.hidden.passRate, 0);
  assert.match(result.stderr, /no \*\.test\.mjs/);
});

test("run: --grep narrows the report to the matching tests", async (t) => {
  const ws = makeWorkspace(t, { withDist: false });
  const testsDir = makeTestsDir(t, { "protocol.test.mjs": PLAIN_TESTS, "faults.test.mjs": DAEMON_TEST });

  const result = await runRunner(t, { ws, testsDir, grep: "^faults:" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.hidden.total, 1);
  assert.equal(result.hidden.tests[0].group, "faults");
});

test("run: a test file that cannot load shows up as one failed test", async (t) => {
  const ws = makeWorkspace(t);
  const testsDir = makeTestsDir(t, { "crash.test.mjs": 'throw new Error("boom at load");\n' });

  const result = await runRunner(t, { ws, testsDir });
  assert.equal(result.code, 0, result.stderr);
  assertHiddenShape(result.hidden);
  // The file has no discoverable test(), but it does fail to load.
  assert.equal(result.hidden.total, 1);
  assert.equal(result.hidden.failed, 1);
  assert.equal(result.hidden.tests[0].group, "crash");
  assert.match(result.hidden.tests[0].title, /the test file failed to load/);
  assert.match(result.hidden.tests[0].error, /boom at load/);
});

test("run: a run that hits the cap still writes hidden.json and marks the hang failed", async (t) => {
  const ws = makeWorkspace(t);
  const testsDir = makeTestsDir(t, {
    "protocol.test.mjs": [
      'import test from "node:test";',
      'test("protocol: finishes at once", () => {});',
      'test("protocol: hangs forever", () => new Promise(() => {}));',
      "",
    ].join("\n"),
  });

  const result = await runRunner(t, { ws, testsDir, capMs: 1500 });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.hidden, `no hidden.json was written\n${result.stderr}`);
  assertHiddenShape(result.hidden);
  assert.equal(result.hidden.total, 2);
  const hang = result.hidden.tests.find((entry) => entry.title === "protocol: hangs forever");
  assert.ok(hang, `the hanging test is missing from ${JSON.stringify(result.hidden.tests)}`);
  assert.equal(hang.status, "failed");
  assert.match(hang.error, /stopped|killed/);
});

test("run: bad arguments exit non-zero", async (t) => {
  const missing = await spawnRunner(t, { args: [] });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--ws is required/);

  const ws = makeWorkspace(t, { withDist: false });
  const testsDir = makeTestsDir(t, { "protocol.test.mjs": PLAIN_TESTS });
  const badGrep = await runRunner(t, { ws, testsDir, grep: "([unclosed" });
  assert.equal(badGrep.code, 1);
  assert.match(badGrep.stderr, /not a valid regular expression/);
});

test("run: discoverTests finds test() and test.skip() titles", (t) => {
  const testsDir = makeTestsDir(t, {
    "policy.test.mjs": [
      'import test from "node:test";',
      'test("policy: one", () => {});',
      'test.skip("policy: two", () => {});',
      "  test(`policy: three`, () => {});",
      "// test('commented out', () => {});",
      "",
    ].join("\n"),
  });
  const found = discoverTests(join(testsDir, "policy.test.mjs")).map((entry) => entry.title);
  assert.deepEqual(found, ["policy: one", "policy: two", "policy: three"]);
  assert.deepEqual(discoverTests(join(testsDir, "missing.test.mjs")), []);
});

test("run: summarise computes passRate and per-group passRate exactly", () => {
  const entry = (title, status) => ({ title, group: title.split(": ")[0], status });
  const empty = summarise([], 12);
  assert.equal(empty.passRate, 0);
  assert.equal(empty.faultScore, 0);
  assert.deepEqual(Object.keys(empty.groups).sort(), [...GROUPS].sort());

  const allSkipped = summarise([entry("cli: a", "skipped")], 1);
  assert.equal(allSkipped.passRate, 0);
  assert.equal(allSkipped.groups.cli.passRate, 0);

  const mixed = summarise(
    [entry("faults: a", "passed"), entry("faults: b", "failed"), entry("cli: c", "passed")],
    3,
  );
  assert.equal(mixed.total, 3);
  assert.equal(mixed.passRate, 2 / 3);
  assert.equal(mixed.groups.faults.passRate, 0.5);
  assert.equal(mixed.groups.cli.passRate, 1);
  assert.equal(mixed.faultScore, 0.5);
});

test("run: buildTests keeps order, splits groups and makes unique ids", () => {
  const file = "/tmp/bl-ws/tests/protocol.test.mjs";
  const events = [
    { type: "test:start", name: "protocol: a", file },
    { type: "test:pass", name: "protocol: a", file, durationMs: 1.4 },
    { type: "test:pass", name: "protocol: a", file, durationMs: 99 }, // duplicate event
    { type: "test:fail", name: "protocol: b", file, durationMs: 2, error: "nope" },
    { type: "test:pass", name: "protocol: b", file, durationMs: 0, skip: true },
    { type: "test:pass", name: "policy: a", file: "/tmp/bl-ws/tests/policy.test.mjs", durationMs: 0 },
    { type: "test:pass", name: "protocol.test.mjs", file, fileEvent: true, durationMs: 50 },
  ];
  const tests = buildTests({ events, discovered: [], finished: true });
  assert.deepEqual(
    tests.map((entry) => [entry.group, entry.title, entry.status]),
    [
      ["protocol", "protocol: a", "passed"],
      ["protocol", "protocol: b", "failed"],
      ["policy", "policy: a", "passed"],
    ],
  );
  assert.equal(tests[0].durationMs, 1);
  assert.equal(tests[1].error, "nope");
  const ids = new Set(tests.map((entry) => entry.id));
  assert.equal(ids.size, tests.length);
});

test("run: buildTests fills the gaps when the run was stopped", () => {
  const file = "/tmp/bl-ws/tests/protocol.test.mjs";
  const tests = buildTests({
    events: [{ type: "test:start", name: "protocol: started", file }],
    discovered: [
      { file, title: "protocol: started" },
      { file, title: "protocol: never ran" },
    ],
    finished: false,
    reason: "the run hit its 240000 ms cap",
  });
  assert.equal(tests.length, 2);
  for (const entry of tests) {
    assert.equal(entry.status, "failed");
    assert.match(entry.error, /did not finish/);
  }
});
