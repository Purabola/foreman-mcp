// Offline tests for bench/run.mjs and bench/schedule.mjs. No real claude, no
// model calls, no network: the CLI is bench/test/fake-claude.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { ALLOWED, DISALLOWED, SUBAGENT_TOOLS, denyRules, hasSubagentTool, promptFor, nudgeText } from "../lib/arms.mjs";
import { AgentTracker } from "../lib/stream.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, "..");
const RUN = path.join(BENCH, "run.mjs");
const SCHEDULE = path.join(BENCH, "schedule.mjs");
const FAKE = path.join(HERE, "fake-claude.mjs");

fs.chmodSync(FAKE, 0o755);

const SKILLS = "foreman,antialgorithm,antislop-design,ste80-humanizer";

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        foreman: {
          command: "node",
          args: ["server.js"],
          env: { FOREMAN_MODEL: "opencode-go/deepseek-v4.1-flash", FOREMAN_AUTH_TOKEN: "s3cret-token" },
        },
        "shared-memory": { command: "node", args: ["memory.js"] },
      },
    }),
  );
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({}));

  const task = path.join(dir, "task");
  fs.mkdirSync(path.join(task, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(task, "node_modules", ".keep"), "");
  fs.writeFileSync(path.join(task, ".gitignore"), "node_modules/\ndist/\n");
  fs.writeFileSync(path.join(task, "GAME.md"), "# Shuttle\n");
  fs.writeFileSync(
    path.join(task, "package.json"),
    JSON.stringify({
      name: "fake-task",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { test: 'node -e "process.exit(Number(process.env.BENCH_FAKE_SMOKE_FAIL || 0))"' },
    }),
  );

  const stretchFile = path.join(dir, "GAME-stretch.md");
  fs.writeFileSync(stretchFile, "# Stretch\n");

  const root = path.join(dir, "root");
  fs.mkdirSync(root, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    FOREMAN_HOME: path.join(home, ".foreman"),
    BENCH_ROOT: root,
    BENCH_TASK_DIR: task,
    BENCH_STRETCH_FILE: stretchFile,
    BENCH_HIDDEN_DIR: path.join(home, ".foreman-bench", "hidden"),
    // Every test drives the fake CLI, never the real one.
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

  return { dir, home, task, root, env, stretchFile };
}

function runCli(script, args, env, timeout = 120_000) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env,
    cwd: BENCH,
    timeout,
  });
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

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

// ── tool lists ──

test("the two arms get exactly the specified tool lists", () => {
  const f = new Set(ALLOWED.F);
  const c = new Set(ALLOWED.C);
  for (const name of ["Read", "Grep", "Glob", "Bash", "Skill", "ToolSearch", "TodoWrite", "WebSearch", "WebFetch", "mcp__shared-memory__*"]) {
    assert.ok(f.has(name), `F misses ${name}`);
    assert.ok(c.has(name), `C misses ${name}`);
  }
  assert.ok(f.has("mcp__foreman__*"));
  assert.ok(!c.has("mcp__foreman__*"));
  for (const name of ["Edit", "Write", "NotebookEdit", "Agent", "Task"]) {
    assert.ok(c.has(name), `C misses ${name}`);
    assert.ok(!f.has(name), `F must not have ${name}`);
  }
  for (const name of ["Agent", "Task"]) {
    assert.ok(SUBAGENT_TOOLS.includes(name), `the subagent tool list misses ${name}`);
    assert.ok(DISALLOWED.F.includes(name), `F must disallow ${name}`);
    assert.ok(!DISALLOWED.C.includes(name), `C must not disallow ${name}`);
  }
  assert.ok(hasSubagentTool(new Set(["Task", "Read"])));
  assert.ok(hasSubagentTool(new Set(["Agent", "Read"])));
  assert.ok(!hasSubagentTool(new Set(["Read", "Bash"])));

  const fd = new Set(DISALLOWED.F);
  const cd = new Set(DISALLOWED.C);
  for (const name of ["AskUserQuestion", "CronCreate", "Workflow", "EnterPlanMode", "SendToProjectContext"]) {
    assert.ok(fd.has(name), `F must disallow ${name}`);
    assert.ok(cd.has(name), `C must disallow ${name}`);
  }
  for (const name of ["Edit", "Write", "NotebookEdit", "Agent", "Task"]) assert.ok(fd.has(name), `F must disallow ${name}`);
  for (const name of ["Task", "Agent", "Edit", "Write", "NotebookEdit"]) assert.ok(!cd.has(name), `C must not disallow ${name}`);
});

// ── the deny rules: the hidden suite and the other half of the bench ──
test("a dry run dir is never added to the deny rules", () => {
  const dirs = ["/root/runs/20261201-100000-F-a1b2", "/root/runs/dry-20261201-080000-C-x1y2"];
  const rules = denyRules({
    otherRunDirs: dirs,
    benchDir: "/repo/bench",
    hiddenRoot: "/home/.foreman-bench",
    foremanTasks: "/home/.foreman/tasks",
  });
  assert.ok(rules.includes("Read(//root/runs/20261201-100000-F-a1b2/**)"), rules.join(" | "));
  assert.ok(!rules.some((rule) => rule.includes("dry-")));
});

// ── dry runs ──

test("dry run for F and C prints command, env, settings and prompt and spawns nothing", (t) => {
  for (const arm of ["F", "C"]) {
    const fixture = makeFixture(t);
    const result = runCli(RUN, [arm, "--dry-run"], fixture.env);
    assert.equal(result.status, 0, result.stderr);
    const out = result.stdout;
    for (const section of ["--- command ---", "--- env ---", "--- settings.json", "--- mcp.json", "--- prompt ---", "--- append system prompt ---", "--- nudge template ---", "--- cap ---"]) {
      assert.ok(out.includes(section), `${arm}: missing section ${section}`);
    }
    assert.ok(out.includes("--permission-mode dontAsk"));
    assert.ok(out.includes("--model claude-opus-5-5"));
    assert.ok(out.includes(promptFor(arm, false)), `${arm}: the prompt is not printed`);
    assert.ok(out.includes(`Benchmark run `));
    assert.ok(!fs.existsSync(fixture.env.FOREMAN_FAKE_ARGS), `${arm}: dry run spawned the CLI`);

    const runDir = onlyRunDir(fixture.root);
    assert.match(path.basename(runDir), /^dry-\d{8}-\d{6}-[FC]-[a-z0-9]{4}$/);
    const raw = readJson(path.join(runDir, "raw", "run.json"));
    assert.equal(raw.dryRun, true);
    assert.equal(raw.arm, arm);
    assert.equal(raw.prompt, promptFor(arm, false));
    assert.equal(raw.promptSentAt, null);
  }
});

test("the dry run redacts env blocks and nothing else", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_AUTH_TOKEN: "s3cret-value", FOREMAN_AUTH_EMPTY: "" };
  const result = runCli(RUN, ["F", "--dry-run"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("FOREMAN_AUTH_TOKEN=<redacted>"), result.stdout);
  assert.ok(result.stdout.includes("FOREMAN_AUTH_EMPTY=\n"), "an empty value stays visible");

  // settings.env is an env block: its keys are redacted, empty values stay "".
  assert.ok(result.stdout.includes('"ANTHROPIC_API_KEY": ""'), "an empty settings env value stays visible");
  // A settings key that only spells "auth" is not a secret.
  assert.ok(result.stdout.includes('"plugin-authoring": "off"'), "plugin-authoring must not be redacted");
  assert.ok(!result.stdout.includes('"plugin-authoring": "<redacted>"'));
  // mcpServers.<name>.env is an env block too.
  assert.ok(result.stdout.includes('"FOREMAN_AUTH_TOKEN": "<redacted>"'), "the mcp server token is hidden");
  assert.ok(result.stdout.includes('"FOREMAN_MODEL": "opencode-go/deepseek-v4.1-flash"'));

  // Redaction is for the printout only: the file on disk is what claude reads.
  const runDir = onlyRunDir(fixture.root);
  const mcp = readJson(path.join(runDir, "config", "opus", "mcp.json"));
  assert.equal(mcp.mcpServers.foreman.env.FOREMAN_MAX_PARALLEL, "3");
  assert.equal(mcp.mcpServers.foreman.env.FOREMAN_AUTH_TOKEN, "s3cret-token");
  assert.equal(mcp.mcpServers.foreman.env.FOREMAN_MODEL, "opencode-go/deepseek-v4.1-flash");
  assert.ok(mcp.mcpServers["shared-memory"]);
});

test("arm C has no foreman server and arm F keeps the rest of its env", (t) => {
  const fixture = makeFixture(t);
  assert.equal(runCli(RUN, ["F", "--dry-run"], fixture.env).status, 0);
  const fDir = onlyRunDir(fixture.root);
  const fMcp = readJson(path.join(fDir, "config", "opus", "mcp.json"));
  assert.ok(fMcp.mcpServers.foreman);
  assert.equal(fMcp.mcpServers.foreman.env.FOREMAN_MAX_PARALLEL, "3");
  assert.ok(fMcp.mcpServers["shared-memory"]);

  const result = runCli(RUN, ["C", "--dry-run"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const cDir = runDirs(fixture.root).find((dir) => dir !== fDir);
  const cMcp = readJson(path.join(cDir, "config", "opus", "mcp.json"));
  assert.equal(cMcp.mcpServers.foreman, undefined);
  assert.ok(cMcp.mcpServers["shared-memory"]);

  const cSettings = readJson(path.join(cDir, "config", "opus", "settings.json"));
  assert.ok(Array.isArray(cSettings.permissions.deny));
});

test("the deny rules name the hidden suite, the bench folder, the task folders and the other real run dirs", (t) => {
  const fixture = makeFixture(t);
  const other = path.join(fixture.root, "runs", "20261201-100000-F-a1b2");
  const smokeRun = path.join(fixture.root, "runs", "20261201-090000-C-sm0k");
  const dryRun = path.join(fixture.root, "runs", "dry-20261201-080000-C-x1y2");
  for (const dir of [other, smokeRun, dryRun]) fs.mkdirSync(dir, { recursive: true });

  const result = runCli(RUN, ["C", "--dry-run"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = runDirs(fixture.root).find((dir) => fs.existsSync(path.join(dir, "config", "opus", "settings.json")));
  assert.ok(runDir, "a dry run folder");
  const deny = readJson(path.join(runDir, "config", "opus", "settings.json")).permissions.deny;

  const hidden = path.join(fixture.home, ".foreman-bench");
  const rule = (dir) => `Read(//${dir.replace(/^\/+/, "")}/**)`;
  assert.ok(deny.includes(rule(hidden)), `missing hidden rule in ${deny.join(" | ")}`);
  assert.ok(deny.includes(rule(BENCH)), "missing bench rule");
  assert.ok(deny.includes(rule(path.join(fixture.home, ".foreman", "tasks"))), "missing foreman tasks rule");
  assert.ok(deny.includes(rule(other)), "missing the other run dir rule");
  assert.ok(deny.includes(rule(smokeRun)), "a smoke run dir stays in the deny list");
  // A dry run never holds model work, so it needs no rule.
  assert.ok(!deny.some((entry) => entry.includes(path.basename(dryRun))), `a dry run dir must stay out: ${deny.join(" | ")}`);
  // The `//` prefix is what makes Claude Code read the path as absolute.
  for (const entry of deny) assert.match(entry, /^Read\(\/\//, `not an absolute Read rule: ${entry}`);
  for (const entry of deny) {
    assert.ok(!entry.includes(runDir), `an arm may read its own run dir: ${entry}`);
  }
});

test("--stretch copies the stretch spec and appends it to the prompt", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--dry-run", "--stretch"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("Also implement GAME-stretch.md, which adds to GAME.md."));
  const runDir = onlyRunDir(fixture.root);
  assert.ok(fs.existsSync(path.join(runDir, "ws", "GAME-stretch.md")), "the stretch spec is in the workspace");
  const raw = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(raw.stretch, true);
  assert.equal(raw.prompt, promptFor("C", true));
});

// ── the stream file ──

test("stream.jsonl stamps every line with t and keeps only the framing stream events", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--cap-min", "1"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const lines = fs
    .readFileSync(path.join(runDir, "raw", "stream.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.ok(lines.length > 0);
  for (const line of lines) assert.equal(typeof line.t, "number", "every kept line carries t");
  assert.ok(lines.some((line) => line.type === "system" && line.subtype === "init"));
  assert.ok(lines.some((line) => line.type === "result"));

  const streamEvents = lines.filter((line) => line.type === "stream_event");
  for (const line of streamEvents) {
    assert.ok(!["content_block_start", "content_block_stop"].includes(line.event.type), `dropped ${line.event.type} was kept`);
  }
  const deltas = streamEvents.filter((line) => line.event.type === "content_block_delta");
  assert.equal(deltas.length, 1, "only the first delta of the message is kept");
  assert.ok(streamEvents.some((line) => line.event.type === "message_start"));
  assert.ok(streamEvents.some((line) => line.event.type === "message_stop"));

  const runJson = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(runJson.sessionId, "fake-session-1");
  assert.equal(runJson.exitCode, 0);
  assert.equal(runJson.nudges.length, 0);
  assert.equal(runJson.smokeChecks.length, 1);
  assert.equal(runJson.smokeChecks[0].passed, true);
  assert.ok(result.stdout.includes(`run-id: ${path.basename(runDir)}`));
});

test("a failing smoke test earns at most three nudges, one per finished turn", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, BENCH_FAKE_SMOKE_FAIL: "1" };
  const result = runCli(RUN, ["C", "--cap-min", "2"], env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const runJson = readJson(path.join(runDir, "raw", "run.json"));

  assert.equal(runJson.nudges.length, 3);
  assert.equal(runJson.smokeChecks.length, 4, "one smoke check per finished turn");
  assert.ok(runJson.smokeChecks.every((check) => check.passed === false));
  for (const nudge of runJson.nudges) {
    assert.equal(nudge.reason, "the visible smoke test fails");
    assert.equal(typeof nudge.at, "number");
  }

  const stdinLines = fs
    .readFileSync(path.join(runDir, "raw", "stdin.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(stdinLines.length, 4, "the prompt plus three nudges");
  assert.equal(stdinLines[0].kind, "prompt");
  assert.equal(stdinLines[0].message.role, "user");
  assert.equal(stdinLines[1].message.content, nudgeText("the visible smoke test fails"));
  assert.equal(stdinLines[3].kind, "nudge");
});

test("the cap stops a run that never ends its turn", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_MODE: "hang" };
  const started = Date.now();
  const result = runCli(RUN, ["C", "--cap-min", "0.05"], env, 60_000);
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(elapsed < 30_000, `the cap took ${elapsed} ms`);

  const runDir = onlyRunDir(fixture.root);
  const runJson = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(runJson.capHit, true);
  assert.equal(runJson.capMs, 3_000);
  assert.equal(runJson.finalResultAt, null);
  assert.ok(result.stdout.includes("cap-hit"));
});

test("a real arm F run finishes cleanly with no foreman tasks", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["F", "--cap-min", "1"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const runJson = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(runJson.arm, "F");
  assert.deepEqual(runJson.foremanTaskIds, []);
  assert.equal(runJson.nudges.length, 0);
  assert.equal(runJson.exitCode, 0);
  assert.ok(fs.existsSync(path.join(runDir, "raw", "limits-before.json")));
  assert.ok(fs.existsSync(path.join(runDir, "raw", "limits-after.json")));
});

test("arm F nudges while a builder is still running and stops it at the end", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_TASK: "1" };
  const result = runCli(RUN, ["F", "--cap-min", "2"], env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const runJson = readJson(path.join(runDir, "raw", "run.json"));

  assert.deepEqual(runJson.foremanTaskIds, ["fake1"]);
  assert.equal(runJson.nudges.length, 3);
  for (const nudge of runJson.nudges) assert.match(nudge.reason, /foreman builders are still working/);
  assert.ok(runJson.smokeChecks.every((check) => check.passed === true));
  assert.ok(
    fs.existsSync(path.join(runDir, "raw", "foreman-tasks", "fake1", "meta.json")),
    "the task folder is copied into raw/",
  );
  assert.ok(result.stdout.includes("Stopped fake1"), result.stdout);
});

// ── limits ──

test("a five-hour window at 71% refuses the run with exit code 3", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_FIVE_HOUR: "0.71" };
  const result = runCli(RUN, ["C", "--cap-min", "0.05"], env, 60_000);
  assert.equal(result.status, 3, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stderr.includes("71%"), result.stderr);

  const runDir = onlyRunDir(fixture.root);
  const before = readJson(path.join(runDir, "raw", "limits-before.json"));
  assert.equal(before.claude.fiveHour.pct, 71);
  assert.equal(before.source.claude, "probe");
  assert.ok(!fs.existsSync(path.join(runDir, "raw", "stream.jsonl")), "nothing was launched");
});

test("--ignore-headroom starts the run anyway", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_FIVE_HOUR: "0.71" };
  const result = runCli(RUN, ["C", "--cap-min", "0.05", "--ignore-headroom"], env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const runJson = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(runJson.nudges.length, 0);
});

test("limits-after falls back to the stream when the probe fails", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--cap-min", "1"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const after = readJson(path.join(runDir, "raw", "limits-after.json"));
  assert.equal(after.source.claude, "probe");
  assert.equal(after.claude.fiveHour.pct, 4);
  assert.equal(after.source.go, "none", "no OpenCode service in the test home");
  assert.ok(after.errors.length > 0);
});

test("the rate limit utilization fraction becomes a percent, in epoch ms", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_FIVE_HOUR: "0.11", FOREMAN_FAKE_SEVEN_DAY: "0.42" };
  const result = runCli(RUN, ["C", "--cap-min", "1"], env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const before = readJson(path.join(runDir, "raw", "limits-before.json"));

  // The CLI reports 0..1 (0.11 is 11%); the snapshot stores 0..100.
  assert.equal(before.claude.fiveHour.pct, 11);
  assert.equal(before.claude.sevenDay.pct, 42);
  // resetsAt arrives in epoch seconds and is stored in epoch ms.
  const now = Date.now();
  assert.ok(before.claude.fiveHour.resetsAt > now, `resetsAt is not in ms: ${before.claude.fiveHour.resetsAt}`);
  assert.ok(before.claude.fiveHour.resetsAt < now + 3 * 3600_000);
  assert.ok(result.stdout.includes("claude five-hour window at 11% before the run"), result.stdout);
});

// ── smoke mode ──

test("smoke mode reports PASS for a healthy arm F launch", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["F", "--smoke", "Say hello and stop."], fixture.env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("foreman:connected"));
  assert.ok(result.stdout.includes("shared-memory:connected"));
  assert.match(result.stdout, /^PASS$/m, result.stdout);
  assert.ok(result.stdout.includes("apiKeySource   none"));
  assert.ok(result.stdout.includes("subagent tool (Task/Agent) no"), result.stdout);

  const runDir = onlyRunDir(fixture.root);
  const runJson = readJson(path.join(runDir, "raw", "run.json"));
  assert.equal(runJson.smoke, true);
  assert.equal(runJson.prompt, "Say hello and stop.");
  assert.equal(runJson.capMs, 180_000);
  assert.equal(runJson.smokeChecks.length, 0, "smoke mode runs no smoke test");
  assert.equal(runJson.nudges.length, 0);
  assert.ok(!fs.existsSync(path.join(runDir, "raw", "limits-before.json")), "smoke mode probes no limits");
});

test("smoke PASS accepts the subagent tool under either name", (t) => {
  // Claude Code 2.1.330 reports "Task" and no "Agent"; the older name still counts.
  for (const [dropTool, label] of [
    ["Agent", "Task only"],
    ["Task", "Agent only"],
    ["Agent,Task", "no subagent tool"],
  ]) {
    const fixture = makeFixture(t);
    const env = { ...fixture.env, FOREMAN_FAKE_DROP_TOOL: dropTool };
    const result = runCli(RUN, ["C", "--smoke", "Say hello and stop."], env, 60_000);
    assert.equal(result.status, 0, result.stderr);
    if (label === "no subagent tool") {
      assert.match(result.stdout, /^FAIL$/m, `${label}: ${result.stdout}`);
      assert.ok(result.stdout.includes("arm C has no subagent tool (Task or Agent)"), result.stdout);
    } else {
      assert.match(result.stdout, /^PASS$/m, `${label}: ${result.stdout}`);
      assert.ok(result.stdout.includes("subagent tool (Task/Agent) yes"), result.stdout);
    }
  }
});

test("smoke FAIL catches a subagent tool in arm F under either name", (t) => {
  for (const tool of ["Task", "Agent"]) {
    const fixture = makeFixture(t);
    const env = { ...fixture.env, FOREMAN_FAKE_ADD_TOOL: tool };
    const result = runCli(RUN, ["F", "--smoke", "Say hello and stop."], env, 60_000);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^FAIL$/m, result.stdout);
    assert.ok(result.stdout.includes(`arm F has the ${tool} tool`), result.stdout);
    assert.ok(result.stdout.includes("subagent tool (Task/Agent) yes"), result.stdout);
  }
});

test("a smoke workspace holds one README and no task", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--smoke", "ok", "--dry-run"], fixture.env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  const ws = path.join(runDir, "ws");

  const entries = fs.readdirSync(ws).filter((name) => name !== ".git");
  assert.deepEqual(entries, ["README.md"], `unexpected workspace contents: ${entries.join(", ")}`);
  assert.match(fs.readFileSync(path.join(ws, "README.md"), "utf8"), /Launch check\. Nothing to build\./);
  assert.ok(!fs.existsSync(path.join(ws, "GAME.md")), "no task spec in a smoke workspace");
  assert.ok(!fs.existsSync(path.join(ws, "node_modules")), "no dependencies in a smoke workspace");
  assert.ok(!fs.existsSync(path.join(ws, "package.json")), "no task package.json in a smoke workspace");

  const log = git(ws, "log", "--oneline").trim().split("\n");
  assert.equal(log.length, 1, `one commit, got ${log.join(" | ")}`);
  assert.equal(git(ws, "status", "--porcelain").trim(), "");
});

test("smoke mode asks for one turn and closes stdin after the first result", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--smoke", "Say hello and stop."], fixture.env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);

  const runJson = readJson(path.join(runDir, "raw", "run.json"));
  const args = runJson.command.args;
  const at = args.indexOf("--max-turns");
  assert.ok(at >= 0, `--max-turns is missing from ${args.join(" ")}`);
  assert.equal(args[at + 1], "1");

  const stdinLines = fs
    .readFileSync(path.join(runDir, "raw", "stdin.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean);
  assert.equal(stdinLines.length, 1, "only the prompt went in");

  const results = fs
    .readFileSync(path.join(runDir, "raw", "stream.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((line) => line.type === "result");
  assert.equal(results.length, 1, "one turn, one result");
  assert.equal(runJson.finalResultAt !== null, true);
  assert.equal(runJson.nudges.length, 0);
  assert.equal(runJson.exitCode === null ? "killed" : "exited", "exited");
});

test("a real run gets no --max-turns", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(RUN, ["C", "--dry-run"], fixture.env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  const runDir = onlyRunDir(fixture.root);
  assert.ok(!readJson(path.join(runDir, "raw", "run.json")).command.args.includes("--max-turns"));
  assert.ok(fs.existsSync(path.join(runDir, "ws", "GAME.md")), "a real run works in the task repo");
});

test("smoke mode fails when the Claude login is not the subscription", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_API_KEY_SOURCE: "api_key" };
  const result = runCli(RUN, ["C", "--smoke", "Say hello and stop."], env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^FAIL$/m, result.stdout);
  assert.ok(result.stdout.includes("apiKeySource is api_key"));
});

// ── the arm C subagent tracker ──

test("the agent tracker follows a background launch until its task notification", () => {
  const tracker = new AgentTracker();
  assert.deepEqual(tracker.pending(), []);

  tracker.add({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "toolu_01LdKMn6c27T8kXB7evsKAYN", name: "Agent", input: { description: "research" } },
      ],
    },
  });
  assert.deepEqual(tracker.pending(), ["toolu_01LdKMn6c27T8kXB7evsKAYN"]);

  tracker.add({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_01LdKMn6c27T8kXB7evsKAYN",
          content: [
            {
              type: "text",
              text:
                "Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it.)\n" +
                "agentId: adeca671a697611c9\n" +
                "The agent is working in the background. You will be notified automatically when it completes.\n" +
                "output_file: /private/tmp/claude-501/x/tasks/adeca671a697611c9.output",
            },
          ],
        },
      ],
    },
  });
  assert.deepEqual(tracker.pending(), ["toolu_01LdKMn6c27T8kXB7evsKAYN"], "still pending until the notification");

  tracker.add({
    type: "user",
    message: {
      content:
        "<task-notification>\n<task-id>a43d3f0b92d1ebdf9</task-id>\n" +
        "<tool-use-id>toolu_01LdKMn6c27T8kXB7evsKAYN</tool-use-id>\n" +
        "<output-file>/private/tmp/claude-501/x/tasks/a43d3f0b92d1ebdf9.output</output-file>\n" +
        "<status>completed</status>\n" +
        "<summary>Agent \"Research\" finished</summary>\n" +
        "</task-notification>",
    },
  });
  assert.deepEqual(tracker.pending(), []);
});

test("the agent tracker clears a foreground subagent result", () => {
  const tracker = new AgentTracker();
  tracker.add({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_fg", name: "Agent", input: {} }] } });
  tracker.add({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_fg", content: [{ type: "text", text: "Done. Wrote the engine." }] }] },
  });
  assert.deepEqual(tracker.pending(), []);
});

test("the agent tracker treats a Task launch exactly like an Agent launch", () => {
  const launchText =
    "Async agent launched successfully. (This tool result is internal metadata.)\n" +
    "agentId: adeca671a697611c9\n" +
    "The agent is working in the background. You will be notified automatically when it completes.";

  for (const name of ["Task", "Agent"]) {
    const tracker = new AgentTracker();
    tracker.add({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${name}`, name, input: {} }] } });
    assert.deepEqual(tracker.pending(), [`toolu_${name}`], `${name}: a launch in flight is pending`);

    // A foreground call reports back inline and stops being pending.
    tracker.add({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: `toolu_${name}`, content: [{ type: "text", text: "Done." }] }] },
    });
    assert.deepEqual(tracker.pending(), [], `${name}: an inline report closes the launch`);

    const background = new AgentTracker();
    background.add({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_bg_${name}`, name, input: {} }] } });
    background.add({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: `toolu_bg_${name}`, content: [{ type: "text", text: launchText }] }] },
    });
    assert.deepEqual(background.pending(), [`toolu_bg_${name}`], `${name}: a background launch waits for its notification`);
    background.add({
      type: "user",
      message: {
        content: `<task-notification>\n<task-id>x</task-id>\n<tool-use-id>toolu_bg_${name}</tool-use-id>\n<status>completed</status>\n</task-notification>`,
      },
    });
    assert.deepEqual(background.pending(), [], `${name}: the notification closes the launch`);
  }
});

// ── the schedule ──

test("the schedule dry run is deterministic for a seed and plans pairs in order", (t) => {
  const fixture = makeFixture(t);
  const first = runCli(SCHEDULE, ["pairs", "--n", "2", "--seed", "42", "--dry-run"], fixture.env);
  const second = runCli(SCHEDULE, ["pairs", "--n", "2", "--seed", "42", "--dry-run"], fixture.env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.ok(first.stdout.includes("pair-01"));
  assert.ok(first.stdout.includes("pair-02"));
  assert.ok(first.stdout.includes("would run: node"));  assert.ok(!fs.existsSync(path.join(fixture.root, "schedule.json")), "a dry run writes no state");
  assert.deepEqual(runDirs(fixture.root), [], "a dry run starts nothing");
});

test("the schedule records the coin-flip order and resumes unfinished pairs", (t) => {
  const fixture = makeFixture(t);
  const plan = runCli(SCHEDULE, ["pairs", "--n", "2", "--seed", "7", "--dry-run"], fixture.env);
  assert.equal(plan.status, 0, plan.stderr);
  const order = /pair-01\s+order ([FC]) -> ([FC])/.exec(plan.stdout);
  assert.ok(order, plan.stdout);

  // Write the state the plan describes, as if the first run had finished.
  const state = {
    seed: 7,
    pairs: [
      { id: "pair-01", pilot: false, order: [order[1], order[2]], runs: { [order[1]]: "20261201-100000-F-a1b2", [order[2]]: null } },
      { id: "pair-02", pilot: false, order: ["F", "C"], runs: { F: null, C: null } },
    ],
  };
  fs.mkdirSync(fixture.root, { recursive: true });
  fs.writeFileSync(path.join(fixture.root, "schedule.json"), JSON.stringify(state, null, 2));

  const resumed = runCli(SCHEDULE, ["pairs", "--n", "2", "--seed", "99", "--dry-run"], fixture.env);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.ok(resumed.stdout.includes(`arm ${order[1]}: done, 20261201-100000-F-a1b2`), resumed.stdout);
  assert.ok(resumed.stdout.includes(`arm ${order[2]}: would run`), resumed.stdout);

  const saved = readJson(path.join(fixture.root, "schedule.json"));
  assert.equal(saved.seed, 7, "a resume keeps the original seed");
});

test("the pilot dry run plans one F and one C", (t) => {
  const fixture = makeFixture(t);
  const result = runCli(SCHEDULE, ["pilot", "--seed", "3", "--dry-run"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("pair-00 (pilot)"));
  assert.equal((result.stdout.match(/would run: node/g) ?? []).length, 2);
  assert.ok(result.stdout.includes("--pilot"));
});
