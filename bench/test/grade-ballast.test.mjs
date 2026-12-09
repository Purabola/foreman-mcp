// Offline tests for the Ballast grading path: grade.mjs run with the Ballast
// descriptor, the blind code-review judge (judge-code) and serve refusing a
// Ballast pair. No real Ballast code, no real claude, no downloads: the
// workspace and the hidden runner are fixtures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { copyReviewableBuild } from "../lib/grade/codejudge.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const benchDir = path.resolve(here, "..");
const repoRoot = path.resolve(benchDir, "..");
const gradeScript = path.join(benchDir, "grade.mjs");
const fixtureWs = path.join(benchDir, "fixtures", "ballast-grade", "ws");
const fixtureHidden = path.join(benchDir, "fixtures", "ballast-grade", "hidden");
const judgeStub = path.relative(repoRoot, path.join(benchDir, "fixtures", "codejudge-stub.mjs"));

const RUN_F = "20261203-100000-F-aa11";
const RUN_C = "20261203-103000-C-bb22";
const RUN_BAD = "20261203-110000-F-cc33";

let tempDir;
let root;

before(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bench-grade-ballast-"));
  root = path.join(tempDir, "root");
  for (const [id, arm] of [
    [RUN_F, "F"],
    [RUN_C, "C"],
  ]) {
    const runDir = path.join(root, "runs", id);
    await fsp.cp(fixtureWs, path.join(runDir, "ws"), { recursive: true });
    await fsp.mkdir(path.join(runDir, "raw"), { recursive: true });
    await fsp.writeFile(
      path.join(runDir, "raw", "run.json"),
      JSON.stringify({ id, arm, task: "ballast", capMs: 1, capHit: false }, null, 2),
    );
  }
  await fsp.writeFile(
    path.join(root, "schedule-ballast.json"),
    JSON.stringify(
      {
        seed: 1,
        pairs: [{ id: "pair-01", pilot: false, order: ["F", "C"], runs: { F: RUN_F, C: RUN_C } }],
      },
      null,
      2,
    ),
  );
});

after(async () => {
  if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true });
});

test("grade run builds, runs the hidden suite and counts the own tests", { timeout: 120_000 }, async () => {
  const result = await runNode([gradeScript, "run", RUN_F, "--root", root], {
    BENCH_HIDDEN_BALLAST_DIR: fixtureHidden,
  });
  assert.equal(result.code, 0, `grade run failed:\n${result.stderr}\n${result.stdout}`);

  const gradeDir = path.join(root, "runs", RUN_F, "grade");
  const grade = JSON.parse(await fsp.readFile(path.join(gradeDir, "grade.json"), "utf8"));
  assert.equal(grade.runId, RUN_F);
  assert.equal(grade.task, "ballast");
  assert.equal(grade.buildOk, true);
  assert.ok(grade.buildMs >= 0);

  assert.equal(grade.hidden.passed, 51);
  assert.equal(grade.hidden.failed, 9);
  assert.equal(grade.hidden.skipped, 0);
  assert.equal(grade.hidden.total, 60);
  assert.equal(grade.hidden.passRate, 0.85);
  assert.equal(grade.hidden.faultScore, 0.75);
  assert.equal(grade.hidden.groups.faults.passRate, 0.75);
  assert.equal(grade.hidden.groups.protocol.total, 10);

  assert.deepEqual(grade.ownTests.npmTestPassed, true);
  assert.equal(grade.ownTests.count, 7);
  assert.ok(grade.ownTests.durationMs >= 0);
  assert.deepEqual(grade.errors, []);

  assert.ok((await fsp.stat(path.join(gradeDir, "build.log"))).size > 0);
  assert.ok((await fsp.stat(path.join(gradeDir, "hidden.json"))).size > 0);
  assert.ok((await fsp.stat(path.join(root, "runs", RUN_F, "ws", "dist", "daemon.js"))).size > 0);
  assert.ok((await fsp.stat(path.join(root, "runs", RUN_F, "ws", "dist", "cli.js"))).size > 0);
});

test("a workspace whose build fails grades with buildOk false and hidden null", { timeout: 120_000 }, async () => {
  const runDir = path.join(root, "runs", RUN_BAD);
  await fsp.cp(fixtureWs, path.join(runDir, "ws"), { recursive: true });
  await fsp.mkdir(path.join(runDir, "raw"), { recursive: true });
  await fsp.writeFile(path.join(runDir, "raw", "run.json"), JSON.stringify({ id: RUN_BAD, task: "ballast" }));
  await fsp.writeFile(
    path.join(runDir, "ws", "build.mjs"),
    'console.error("fixture: this build fails on purpose");\nprocess.exit(4);\n',
  );

  const result = await runNode([gradeScript, "run", RUN_BAD, "--root", root], {
    BENCH_HIDDEN_BALLAST_DIR: fixtureHidden,
  });
  assert.equal(result.code, 0, `grade run should not throw:\n${result.stderr}\n${result.stdout}`);

  const grade = JSON.parse(await fsp.readFile(path.join(runDir, "grade", "grade.json"), "utf8"));
  assert.equal(grade.buildOk, false);
  assert.equal(grade.hidden, null);
  assert.ok(grade.errors.some((line) => /build failed/.test(line)), `errors: ${grade.errors.join(" | ")}`);
  assert.ok(grade.errors.some((line) => /hidden suite was skipped/.test(line)));
  // npm test still runs and reports its 7 tests.
  assert.equal(grade.ownTests.npmTestPassed, true);
  assert.equal(grade.ownTests.count, 7);
});

test("judge-code with agreeing rounds names the preferred run", { timeout: 120_000 }, async () => {
  const result = await runCodeJudge("agree", "A,B");
  assert.equal(result.code, 0, `judge-code failed:\n${result.stderr}\n${result.stdout}`);

  const judge = JSON.parse(await fsp.readFile(path.join(root, "judge-ballast", "pair-01.json"), "utf8"));
  assert.equal(judge.pairId, "pair-01");
  assert.equal(judge.task, "ballast");
  assert.equal(judge.stub, true);
  assert.equal(judge.rounds.length, 2);

  const [first, second] = judge.rounds;
  assert.deepEqual(second.labels, { A: first.labels.B, B: first.labels.A });
  assert.equal(first.preferred, "A");
  assert.equal(second.preferred, "B");
  assert.deepEqual(Object.values(first.labels).sort(), [RUN_F, RUN_C].sort());

  for (const round of judge.rounds) {
    for (const side of ["A", "B"]) {
      for (const dimension of ["errorHandling", "structure", "testQuality", "specCoverage", "overall"]) {
        const value = round.scores[side][dimension];
        assert.ok(Number.isFinite(value) && value >= 1 && value <= 10, `${side}.${dimension} is ${value}`);
      }
      assert.ok(Array.isArray(round.scores[side].gaps));
      assert.ok(round.scores[side].notes.length > 0);
    }
  }

  // Round 1 prefers A, round 2 prefers B; with the swap that is the same run.
  assert.equal(judge.verdict, first.labels.A);
  assert.equal(judge.agree, true);
});

test("judge-code with disagreeing rounds gives a tie", { timeout: 120_000 }, async () => {
  const result = await runCodeJudge("disagree", "A,A");
  assert.equal(result.code, 0, `judge-code failed:\n${result.stderr}\n${result.stdout}`);

  const judge = JSON.parse(await fsp.readFile(path.join(root, "judge-ballast", "pair-01.json"), "utf8"));
  assert.equal(judge.rounds[0].preferred, "A");
  assert.equal(judge.rounds[1].preferred, "A");
  assert.equal(judge.verdict, "tie");
  assert.equal(judge.agree, false);
});

test("copied code drops forbidden names, binaries and generated folders", async () => {
  const ws = path.join(tempDir, "copy-ws");
  const dest = path.join(tempDir, "copy-dest");
  await writeTree(ws, {
    "package.json": '{"name":"foreman-fixture"}\n',
    "src/app.ts": '// Built by Claude Code, reviewed by Opus, routed through DeepSeek.\nexport const x = 1;\n',
    "src/plain.ts": "export const y = 2;\n",
    "sub/real.ts": "// anthropic via opencode\n",
    "sub/claude-tools.mjs": "export const z = 3;\n",
    "CLAUDE.md": "notes\n",
    "AGENTS.md": "notes\n",
    "SPEC.md": "# spec\n",
    "foreman-notes.md": "notes\n",
    "debug.log": "log\n",
    "node_modules/pkg/index.js": "module.exports = 1;\n",
    "dist/daemon.js": "console.log(1);\n",
    ".git/config": "[core]\n",
    ".foreman/meta.json": "{}\n",
    "coverage/lcov.info": "TN:\n",
    "big.ts": `${"x".repeat(210 * 1024)}\n`,
  });
  await fsp.writeFile(path.join(ws, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x00]));

  const copied = await copyReviewableBuild({ wsDir: ws, destDir: dest });
  copied.sort();

  assert.ok(copied.includes("src/app.ts"));
  assert.ok(copied.includes("src/plain.ts"));
  assert.ok(copied.includes("sub/real.ts"));
  assert.ok(copied.includes("package.json"));
  assert.ok(!copied.includes("big.ts"), "a file over 200 KB was copied");
  assert.ok(!copied.includes("bin.dat"), "a binary file was copied");

  const walk = async (dir, prefix = "") => {
    const found = [];
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) found.push(...(await walk(path.join(dir, entry.name), `${rel}/`)));
      else found.push(rel);
    }
    return found;
  };
  const files = (await walk(dest)).sort();
  assert.deepEqual(files, copied);

  const forbiddenWord = /\b(foreman|claude(?:\s+code)?|opus|deepseek|opencode|anthropic)\b/i;
  for (const rel of files) {
    for (const segment of rel.split("/")) {
      assert.ok(!["node_modules", "dist", ".git", ".foreman", "coverage"].includes(segment), `copied ${rel}`);
      assert.ok(!/foreman|claude|opencode/i.test(segment), `copied ${rel} with a forbidden name`);
      assert.ok(!segment.endsWith(".log"), `copied ${rel}`);
      assert.ok(segment !== "CLAUDE.md" && segment !== "AGENTS.md" && segment !== "SPEC.md", `copied ${rel}`);
    }
    const body = await fsp.readFile(path.join(dest, rel), "utf8");
    assert.ok(!forbiddenWord.test(body), `${rel} still names a tool: ${body.slice(0, 120)}`);
  }

  const app = await fsp.readFile(path.join(dest, "src", "app.ts"), "utf8");
  assert.ok(app.includes("[name]"));
  assert.equal((app.match(/Claude|Opus|DeepSeek/g) ?? []).length, 0);
});

test("serve refuses a Ballast pair", { timeout: 30_000 }, async () => {
  const result = await runNode([gradeScript, "serve", "pair-01", "--root", root], {}, 15_000);
  assert.notEqual(result.code, 0, "serve should refuse a Ballast pair");
  assert.match(result.stderr, /no playtest/);
  assert.match(result.stderr, /judge-code/);
});

function runCodeJudge(label, preferred) {
  return runNode([gradeScript, "judge-code", "pair-01", "--root", root], {
    BENCH_JUDGE_CMD: `node ${judgeStub}`,
    BENCH_JUDGE_PREFER: preferred,
    BENCH_JUDGE_STUB_STATE: path.join(tempDir, `state-${label}`),
  });
}

async function writeTree(base, files) {
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(base, rel);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, body);
  }
}

function runNode(args, env = {}, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timeout after ${timeoutMs} ms: node ${args.join(" ")}\n${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
