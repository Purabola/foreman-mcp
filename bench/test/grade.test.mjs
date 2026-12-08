// Offline tests for bench/grade.mjs: grading a run, the blind judge and the
// A/B playtest server. No real claude, no real hidden suite, no downloads.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const benchDir = path.resolve(here, "..");
const repoRoot = path.resolve(benchDir, "..");
const gradeScript = path.join(benchDir, "grade.mjs");
const dummySite = path.join(benchDir, "fixtures", "dummy-game", "site");
const stubHidden = path.join(benchDir, "fixtures", "stub-hidden");
const judgeStub = path.relative(repoRoot, path.join(benchDir, "fixtures", "judge-stub.mjs"));

const RUN_F = "20261201-100000-F-a1b2";
const RUN_C = "20261201-103000-C-c3d4";
const SHOT_NAMES = ["shots/1-menu.png", "shots/2-serve.png", "shots/3-rally.png", "shots/4-over.png"];
const FRAME_NAMES = Array.from({ length: 10 }, (_, i) => `frames/f${String(i + 1).padStart(2, "0")}.png`);

let tempDir;
let root;

before(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bench-grade-test-"));
  root = path.join(tempDir, "root");
  for (const [id, arm] of [
    [RUN_F, "F"],
    [RUN_C, "C"],
  ]) {
    const rawDir = path.join(root, "runs", id, "raw");
    await fsp.mkdir(rawDir, { recursive: true });
    await fsp.writeFile(
      path.join(rawDir, "run.json"),
      JSON.stringify(
        {
          id,
          arm,
          stretch: false,
          pilot: false,
          smoke: false,
          dryRun: false,
          claudeVersion: "2.0.0",
          model: "claude-opus-5-5",
          effort: "high",
          command: { bin: "claude", args: [], cwd: path.join(root, "runs", id, "ws") },
          prompt: "test prompt",
          appendSystemPrompt: "",
          startedAt: 1,
          promptSentAt: 2,
          finalResultAt: null,
          endedAt: null,
          capMs: 1,
          capHit: false,
          exitCode: null,
          sessionId: null,
          nudges: [],
          smokeChecks: [],
          foremanTaskIds: [],
        },
        null,
        2,
      ),
    );
  }
  await fsp.writeFile(
    path.join(root, "schedule.json"),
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

test("grade run builds, runs the hidden suite and records media", { timeout: 300_000 }, async () => {
  const env = { BENCH_HIDDEN_DIR: stubHidden, BENCH_PLAY_SECONDS: "4" };
  for (const id of [RUN_F, RUN_C]) {
    const result = await runNode([gradeScript, "run", id, "--root", root, "--dist", dummySite], env);
    assert.equal(result.code, 0, `grade run ${id} failed:\n${result.stderr}\n${result.stdout}`);
  }

  const gradeDir = path.join(root, "runs", RUN_F, "grade");
  const grade = JSON.parse(await fsp.readFile(path.join(gradeDir, "grade.json"), "utf8"));
  assert.equal(grade.runId, RUN_F);
  assert.equal(grade.buildOk, true);
  assert.ok(grade.buildMs >= 0);
  assert.deepEqual(grade.hidden, { passed: 20, failed: 5, skipped: 0, total: 25, passRate: 0.8 });
  assert.deepEqual(grade.shots, SHOT_NAMES);
  assert.deepEqual(grade.frames, FRAME_NAMES);
  assert.equal(grade.video, "play.webm");
  assert.deepEqual(grade.errors, []);

  for (const rel of [...SHOT_NAMES, ...FRAME_NAMES]) {
    const stat = await fsp.stat(path.join(gradeDir, rel));
    assert.ok(stat.size > 1000, `${rel} is only ${stat.size} bytes`);
  }
  const video = await fsp.stat(path.join(gradeDir, "play.webm"));
  assert.ok(video.size > 1000, `play.webm is only ${video.size} bytes`);
  assert.ok((await fsp.stat(path.join(gradeDir, "build.log"))).size > 0);
  assert.ok((await fsp.stat(path.join(gradeDir, "hidden.json"))).size > 0);
  assert.ok((await fsp.stat(path.join(gradeDir, "dist", "index.html"))).size > 0);
});

test("judge scores the pair blindly and records labels", { timeout: 120_000 }, async () => {
  const result = await runNode([gradeScript, "judge", "pair-01", "--root", root], {
    BENCH_JUDGE_CMD: `node ${judgeStub}`,
  });
  assert.equal(result.code, 0, `grade judge failed:\n${result.stderr}\n${result.stdout}`);

  const judge = JSON.parse(await fsp.readFile(path.join(root, "judge", "pair-01.json"), "utf8"));
  assert.equal(judge.pairId, "pair-01");
  assert.equal(judge.stub, true);
  assert.deepEqual(Object.values(judge.labels).sort(), [RUN_F, RUN_C].sort());
  for (const side of ["A", "B"]) {
    for (const dimension of ["look", "readability", "alive", "overall"]) {
      const value = judge.scores[side][dimension];
      assert.ok(Number.isFinite(value) && value >= 1 && value <= 10, `${side}.${dimension} is ${value}`);
    }
    assert.equal(typeof judge.scores[side].notes, "string");
    assert.ok(judge.scores[side].notes.length > 0);
  }
});

test("judge reply parsing tolerates fences and the claude envelope", async () => {
  const { parseJudgeReply } = await import("../lib/grade/judge.mjs");
  const reply = {
    A: { look: 5, readability: 6, alive: 7, overall: 6, notes: "a" },
    B: { look: 8, readability: 9, alive: 7, overall: 8, notes: "b" },
  };
  assert.deepEqual(parseJudgeReply(`Here you go:\n\`\`\`json\n${JSON.stringify(reply)}\n\`\`\`\n`), reply);
  assert.deepEqual(parseJudgeReply(JSON.stringify({ type: "result", result: JSON.stringify(reply) })), reply);
  assert.throws(() => parseJudgeReply("no json here"));
  assert.throws(() => parseJudgeReply(JSON.stringify({ A: { look: 0 }, B: reply.B })));
});

test("playtest server serves both builds and takes a score", { timeout: 60_000 }, async () => {
  const child = spawn(process.execPath, [gradeScript, "serve", "pair-01", "--root", root, "--port", "0"], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  try {
    const url = await waitForUrl(() => stdout, stderr, 15_000);
    const base = new URL(url);
    const playtestFile = path.join(root, "playtest", "pair-01.json");

    const fresh = JSON.parse(await fsp.readFile(playtestFile, "utf8"));
    assert.equal(fresh.pairId, "pair-01");
    assert.deepEqual(Object.values(fresh.labels).sort(), [RUN_F, RUN_C].sort());
    assert.equal(fresh.scores.a, null);
    assert.equal(fresh.scores.b, null);

    const home = await request(base, { path: "/" });
    assert.equal(home.status, 200);
    assert.match(home.body, /<form[^>]*action="\/score"/);
    assert.match(home.body, /href="\/a\/"/);
    assert.match(home.body, /href="\/b\/"/);
    assert.match(home.body, /target="_blank"/);
    assert.match(home.body, /name="a-feel"/);
    assert.match(home.body, /name="b-notes"/);
    assert.ok(!home.body.includes(RUN_F) && !home.body.includes(RUN_C), "home page leaks a run id");
    assert.ok(!/foreman|claude/i.test(home.body), "home page leaks an arm name");

    const buildA = await request(base, { path: "/a/" });
    assert.equal(buildA.status, 200);
    assert.match(buildA.headers["content-type"] ?? "", /text\/html/);
    assert.match(buildA.body, /window\.__game/);

    const buildB = await request(base, { path: "/b/index.html" });
    assert.equal(buildB.status, 200);
    assert.match(buildB.body, /window\.__game/);

    const missing = await request(base, { path: "/a/no-such-file.js" });
    assert.equal(missing.status, 404);

    const save = await request(base, {
      method: "POST",
      path: "/score",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a-feel=7&a-notes=Nice+shots&b-feel=5&b-notes=Meh.",
    });
    assert.equal(save.status, 200);
    assert.match(save.body, /Saved/);

    const saved = JSON.parse(await fsp.readFile(playtestFile, "utf8"));
    assert.deepEqual(saved.labels, fresh.labels);
    assert.deepEqual(saved.scores, { a: { feel: 7, notes: "Nice shots" }, b: { feel: 5, notes: "Meh." } });

    const bad = await request(base, {
      method: "POST",
      path: "/score",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a-feel=11&a-notes=x&b-feel=5&b-notes=y",
    });
    assert.equal(bad.status, 400);
    const unchanged = JSON.parse(await fsp.readFile(playtestFile, "utf8"));
    assert.deepEqual(unchanged.scores, saved.scores);

    for (const attempted of [
      "/a/../../raw/run.json",
      "/a/%2e%2e/%2e%2e/raw/run.json",
      "/a/..%2f..%2fraw%2frun.json",
      "/b/%2E%2E%2F%2E%2E%2Fraw%2Frun.json",
    ]) {
      const result = await request(base, { path: attempted });
      assert.ok(result.status >= 400 && result.status < 500, `${attempted} should be refused, got ${result.status}`);
      assert.ok(!result.body.includes(RUN_F), `${attempted} leaked a run file`);
    }
  } finally {
    child.kill("SIGKILL");
    await Promise.race([once(child, "close").catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
});

function runNode(args, env = {}, timeoutMs = 300_000) {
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

async function waitForUrl(readStdout, readStderr, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const match = readStdout().match(/http:\/\/127\.0\.0\.1:\d+\//);
    if (match) return match[0];
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`playtest server did not print a URL\nstdout: ${readStdout()}\nstderr: ${readStderr()}`);
}

// Sends the path exactly as given: fetch() would normalise "../" away, and the
// traversal test needs the server to see it.
function request(base, { method = "GET", path: requestPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: base.hostname, port: base.port, method, path: requestPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error(`request timeout: ${requestPath}`)));
    req.end(body);
  });
}
