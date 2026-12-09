// Offline tests for bench/run.mjs and bench/schedule.mjs. No real claude, no
// model calls, no network: the CLI is bench/test/fake-claude.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { ALLOWED, DISALLOWED, SUBAGENT_TOOLS, READ_ONLY_BASH, denyRules, flagTools, settingsAllow, hasSubagentTool, promptFor, nudgeText } from "../lib/arms.mjs";
import { lock, lockTargets, restoreStale, peekPatterns, findPeeks, scanText } from "../lib/lock.mjs";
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
    BENCH_LOCK_REPO: "0",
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
  for (const name of ["Read", "Grep", "Glob", "Skill", "ToolSearch", "TodoWrite"]) {
    assert.ok(f.has(name), `F misses ${name}`);
    assert.ok(c.has(name), `C misses ${name}`);
  }
  // Full Bash in C only; F gets read-only prefixes. Neither arm gets the web.
  assert.ok(c.has("Bash"));
  assert.ok(!f.has("Bash"));
  for (const rule of READ_ONLY_BASH) assert.ok(f.has(rule), `F misses ${rule}`);
  assert.ok(!f.has("mcp__shared-memory__*") && !c.has("mcp__shared-memory__*"), "no shared memory in a run");
  assert.ok(f.has("Bash(git status:*)") && f.has("Bash(npm test:*)"));
  for (const name of ["WebSearch", "WebFetch"]) {
    assert.ok(!f.has(name) && !c.has(name), `${name} must not be allowed`);
    assert.ok(DISALLOWED.F.includes(name) && DISALLOWED.C.includes(name), `${name} must be disallowed`);
  }
  // Rules with arguments go to settings.json, never the comma-joined flag.
  assert.ok(flagTools("F").every((rule) => !rule.includes("(")));
  assert.deepEqual(settingsAllow("F"), READ_ONLY_BASH);
  assert.deepEqual(settingsAllow("C"), []);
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

test("the arm C prompt names the Task tool", () => {
  assert.match(promptFor("C", false), /\(Task tool\)/);
  assert.doesNotMatch(promptFor("C", false), /Agent tool/);
  assert.doesNotMatch(promptFor("F", false), /Task tool|subagent/);
});

// ── the lock ──

test("lock sets chmod 000, unlock restores modes and reports tampering", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => {
    for (const name of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, name), 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = path.join(dir, "root");
  const a = path.join(dir, "a");
  const b = path.join(dir, "b.md");
  fs.mkdirSync(a, { mode: 0o755 });
  fs.writeFileSync(b, "x", { mode: 0o644 });
  const held = lock({ root, runId: "r1", targets: [a, b] });
  assert.equal(fs.statSync(a).mode & 0o777, 0);
  assert.equal(fs.statSync(b).mode & 0o777, 0);
  assert.ok(fs.existsSync(path.join(root, "lock.json")));
  fs.chmodSync(b, 0o600); // a run that unlocked a file by itself
  const result = held.unlock();
  assert.equal(fs.statSync(a).mode & 0o777, 0o755);
  assert.equal(fs.statSync(b).mode & 0o777, 0o644);
  assert.deepEqual(result.tampered.map((entry) => entry.path), [b]);
  assert.ok(!fs.existsSync(path.join(root, "lock.json")));
  assert.equal(held.unlock(), result, "unlock is idempotent");
});

test("a nested target is dropped, and a lock that cannot finish gives everything back", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-nest-"));
  t.after(() => {
    for (const p of [path.join(dir, "outer"), path.join(dir, "outer", "inner"), path.join(dir, "first")]) {
      try { fs.chmodSync(p, 0o755); } catch { /* gone */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const outer = path.join(dir, "outer");
  const inner = path.join(outer, "inner");
  const first = path.join(dir, "first");
  fs.mkdirSync(inner, { recursive: true, mode: 0o755 });
  fs.mkdirSync(first, { mode: 0o755 });

  // lockTargets keeps only the outer folder: the real case was ~/.foreman-bench
  // and ~/.foreman-bench/hidden both coming from the task descriptors.
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const targets = lockTargets({ root, ownRunDir: null, hiddenRoot: outer, repo: false });
  assert.ok(targets.includes(outer));
  assert.ok(!targets.includes(inner), "a path inside another target is not locked on its own");

  // Given a nested list anyway, lock() fails on the inner path and restores
  // what it had already locked, leaving no lock.json behind.
  assert.throws(() => lock({ root, runId: "r-nest", targets: [first, outer, inner] }), /EACCES|EPERM/);
  assert.equal(fs.statSync(first).mode & 0o777, 0o755);
  assert.equal(fs.statSync(outer).mode & 0o777, 0o755);
  assert.ok(!fs.existsSync(path.join(root, "lock.json")));
});

test("a stale lock from a killed run is restored", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "root");
  const a = path.join(dir, "a");
  fs.mkdirSync(a, { mode: 0o750 });
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "lock.json"), JSON.stringify({ runId: "dead", entries: [{ path: a, mode: 0o750 }] }));
  fs.chmodSync(a, 0);
  assert.deepEqual(restoreStale(root, () => {}), [a]);
  assert.equal(fs.statSync(a).mode & 0o777, 0o750);
});

test("lock targets cover the other real runs but not the own run or dry runs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runs = path.join(dir, "runs");
  for (const name of ["20261201-100000-F-a1b2", "dry-20261201-080000-C-x1y2", "20261201-110000-C-own1"]) {
    fs.mkdirSync(path.join(runs, name), { recursive: true });
  }
  const hidden = path.join(dir, "hidden-root");
  fs.mkdirSync(hidden);
  const targets = lockTargets({ root: dir, ownRunDir: path.join(runs, "20261201-110000-C-own1"), hiddenRoot: hidden });
  assert.ok(targets.includes(hidden));
  assert.ok(targets.includes(path.join(runs, "20261201-100000-F-a1b2")));
  assert.ok(!targets.some((target) => target.includes("dry-") || target.includes("own1")));
  assert.ok(targets.includes(path.join(BENCH, "reference")));
  assert.ok(targets.includes(path.join(BENCH, "hidden")));
  assert.ok(!targets.includes(path.join(BENCH, "test")), "the fake CLI lives in bench/test");
  assert.ok(targets.includes(path.join(BENCH, "..", ".git")) || targets.includes(path.resolve(BENCH, "..", ".git")));
  const bare = lockTargets({ root: dir, ownRunDir: "", hiddenRoot: hidden, repo: false });
  assert.ok(!bare.includes(path.join(BENCH, "reference")));
});

test("lock targets hide the rest of the bench root but not the own run or runs/", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const own = path.join(dir, "runs", "20261201-110000-C-own1");
  fs.mkdirSync(path.join(own, "config"), { recursive: true });
  fs.mkdirSync(path.join(dir, "runs", "20261201-100000-F-a1b2"), { recursive: true });
  for (const name of ["judge", "playtest", "setup-checks", "fixture-report", "probe"]) fs.mkdirSync(path.join(dir, name));
  for (const name of ["schedule.json", "pilot.log", "pilot-1.log", "notes.txt"]) fs.writeFileSync(path.join(dir, name), "x");
  fs.mkdirSync(path.join(dir, "sub.log")); // a folder named like a log is not a log file
  const targets = lockTargets({ root: dir, ownRunDir: own, hiddenRoot: path.join(dir, "nope"), repo: false });
  for (const name of ["schedule.json", "judge", "playtest", "setup-checks", "fixture-report", "probe", "pilot.log", "pilot-1.log"]) {
    assert.ok(targets.includes(path.join(dir, name)), `${name} is locked`);
  }
  assert.ok(!targets.includes(path.join(dir, "notes.txt")));
  assert.ok(!targets.includes(path.join(dir, "sub.log")));
  assert.ok(!targets.includes(path.join(dir, "runs")), "runs/ itself stays open");
  assert.ok(!targets.some((target) => target === own || target.startsWith(own + path.sep)), "the own run, config/ included, stays open");
  assert.ok(targets.includes(path.join(dir, "runs", "20261201-100000-F-a1b2")));
  assert.ok(!targets.includes(path.join(dir, "lock.json")), "lock() handles lock.json itself");
  // A root without these paths locks only what exists.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.deepEqual(lockTargets({ root: empty, ownRunDir: "", hiddenRoot: path.join(empty, "nope"), repo: false }), []);
});

test("lock.json is locked with the rest, and unlock and restoreStale give it back", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => {
    for (const name of ["root/lock.json", "root/schedule.json", "root/probe"]) {
      try {
        fs.chmodSync(path.join(dir, name), 0o755);
      } catch {
        /* gone */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "probe"), { recursive: true });
  fs.writeFileSync(path.join(root, "schedule.json"), "{}", { mode: 0o644 });
  const targets = lockTargets({ root, ownRunDir: "", hiddenRoot: path.join(dir, "nope"), repo: false });

  const held = lock({ root, runId: "r1", targets });
  const file = path.join(root, "lock.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0, "lock.json is hidden too");
  assert.equal(fs.statSync(path.join(root, "schedule.json")).mode & 0o777, 0);
  assert.throws(() => fs.readFileSync(path.join(root, "schedule.json"), "utf8"), /EACCES|EPERM/);
  const result = held.unlock();
  assert.deepEqual(result.tampered, []);
  assert.ok(!fs.existsSync(file));
  assert.equal(fs.statSync(path.join(root, "schedule.json")).mode & 0o777, 0o644);

  // A run killed with SIGKILL leaves lock.json at 000: the next lock() reads it anyway.
  const killed = lock({ root, runId: "r2", targets });
  assert.equal(fs.statSync(file).mode & 0o777, 0);
  assert.deepEqual(restoreStale(root, () => {}).sort(), targets.slice().sort());
  assert.ok(!fs.existsSync(file));
  assert.equal(fs.statSync(path.join(root, "probe")).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(root, "schedule.json")).mode & 0o777, 0o644);
  killed.unlock();
  lock({ root, runId: "r3", targets }).unlock(); // a second lock after a stale one works
  assert.ok(!fs.existsSync(file));
});

test("a run that unlocks lock.json by itself is reported as tampered", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const held = lock({ root, runId: "r1", targets: [] });
  fs.chmodSync(path.join(root, "lock.json"), 0o644);
  assert.deepEqual(held.unlock().tampered.map((entry) => entry.path), [path.join(root, "lock.json")]);
});

test("peeks find a locked path in tool input and skip the init line", () => {
  const patterns = peekPatterns({ targets: ["/Users/x/.foreman-bench"], arm: "C", home: "/Users/x" });
  assert.ok(patterns.includes("~/.foreman-bench"));
  assert.ok(patterns.includes(".foreman/tasks"));
  assert.ok(!peekPatterns({ targets: [], arm: "F" }).includes(".foreman/tasks"));
  const stream = [
    JSON.stringify({ type: "system", subtype: "init", cwd: "/Users/x/foreman-mcp/bench" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls ~/code/foreman-mcp/bench/reference" } }] } }),
  ].join("\n");
  const peeks = findPeeks([{ where: "stream.jsonl", text: scanText(stream) }], patterns);
  assert.equal(peeks.length, 1);
  assert.equal(peeks[0].pattern, "foreman-mcp/bench");
  assert.deepEqual(findPeeks([{ where: "s", text: scanText(stream.split("\n")[0]) }], patterns), []);
});

test("injected context is not a peek, tool inputs and tool results still are", () => {
  const patterns = peekPatterns({ targets: [], arm: "C", home: "/Users/bench" });
  const claudeMd =
    "<system-reminder>\nContents of /Users/bench/.claude/CLAUDE.md (user's private global instructions for all projects):\n\n" +
    "My long-term AI memory is at `~/AI-Memory/vault`. Use the `shared-memory` MCP tools.\n</system-reminder>";
  const lines = [
    // The CLI's own entries: a CLAUDE.md meta message, attachments and request dumps.
    { type: "user", isMeta: true, message: { role: "user", content: claudeMd } },
    { type: "attachment", attachment: { type: "instructions", content: "read ~/AI-Memory/vault" } },
    { type: "api-request-blob", blob: [{ text: "~/AI-Memory/vault mcp__shared-memory" }] },
    { type: "system", subtype: "hook_response", output: "memory at ~/AI-Memory/vault" },
    // A user message that carries the reminder next to the real prompt.
    { type: "user", message: { role: "user", content: [{ type: "text", text: claudeMd }, { type: "text", text: "Implement the sound module." }] } },
    { type: "user", message: { role: "user", content: `${claudeMd}\nImplement the sound module.` } },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /Users/bench/.claude/skills/x\nmentions AI-Memory" }] } },
    { type: "user", message: { role: "user", content: "Stop hook feedback:\nCall mcp__shared-memory__add_memory" } },
  ];
  const text = scanText(lines.map((line) => JSON.stringify(line)).join("\n"));
  assert.deepEqual(findPeeks([{ where: "t", text }], patterns), [], "injected text is skipped");
  assert.ok(text.includes("Implement the sound module."), "the real prompt stays");

  // What an agent sends or gets back still counts, even inside the same file.
  const agent = [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls ~/AI-Memory/vault" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Inbox/ at /Users/bench/AI-Memory/vault" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "ToolSearch", input: { query: "select:mcp__shared-memory__search_memory" } }] } },
  ];
  const one = (entry) => findPeeks([{ where: "t", text: scanText([...lines, entry].map((line) => JSON.stringify(line)).join("\n")) }], patterns);
  assert.deepEqual(one(agent[0]).map((peek) => peek.pattern), ["AI-Memory"], "a tool input counts");
  assert.deepEqual(one(agent[1]).map((peek) => peek.pattern), ["AI-Memory"], "a tool result counts");
  assert.deepEqual(one(agent[2]).map((peek) => peek.pattern), ["mcp__shared-memory"], "a tool search input counts");
  // A line that is not JSON is kept, so nothing hides behind a parse error.
  assert.ok(scanText("not json AI-Memory").includes("AI-Memory"));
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
  assert.equal(mcp.mcpServers["shared-memory"], undefined, "no shared memory in a run");
});

test("arm C has no foreman server and arm F keeps the rest of its env", (t) => {
  const fixture = makeFixture(t);
  assert.equal(runCli(RUN, ["F", "--dry-run"], fixture.env).status, 0);
  const fDir = onlyRunDir(fixture.root);
  const fMcp = readJson(path.join(fDir, "config", "opus", "mcp.json"));
  assert.ok(fMcp.mcpServers.foreman);
  assert.equal(fMcp.mcpServers.foreman.env.FOREMAN_MAX_PARALLEL, "3");
  assert.equal(fMcp.mcpServers.foreman.env.FOREMAN_PARALLEL_SCOPE, "project");
  assert.equal(fMcp.mcpServers["shared-memory"], undefined);

  const result = runCli(RUN, ["C", "--dry-run"], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const cDir = runDirs(fixture.root).find((dir) => dir !== fDir);
  const cMcp = readJson(path.join(cDir, "config", "opus", "mcp.json"));
  assert.equal(cMcp.mcpServers.foreman, undefined);
  assert.equal(cMcp.mcpServers["shared-memory"], undefined);

  const cSettings = readJson(path.join(cDir, "config", "opus", "settings.json"));
  assert.ok(Array.isArray(cSettings.permissions.deny));
  assert.equal(cSettings.disableAllHooks, true, "the user's hooks are off in a run");
  assert.ok(cSettings.permissions.deny.some((rule) => rule.includes("AI-Memory")));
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

  // stopTask leaves the state alone; nothing sweeps after the CLI is gone, so
  // the harness settles it. The copy in raw/ and the live task agree.
  const live = readJson(path.join(fixture.home, ".foreman", "tasks", "fake1", "meta.json"));
  const copied = readJson(path.join(runDir, "raw", "foreman-tasks", "fake1", "meta.json"));
  for (const meta of [live, copied]) {
    assert.equal(meta.state, "stopped");
    assert.equal(meta.exitReported, true);
    assert.equal(meta.stopReason, "bench run ended");
  }
});

test("arm F settles a scout and a queued task too, and leaves other projects alone", (t) => {
  const fixture = makeFixture(t);
  const tasks = path.join(fixture.home, ".foreman", "tasks");
  const other = path.join(fixture.dir, "other-project");
  fs.mkdirSync(other);
  // The fake CLI writes fake1 for the workspace; these three are seeded by hand
  // and need the workspace path, which exists only after the run starts, so the
  // run is driven by a wrapper that adds them from inside the fake CLI.
  const wrapper = path.join(fixture.dir, "fake-with-tasks.mjs");
  fs.writeFileSync(
    wrapper,
    `#!/usr/bin/env node
import fs from "node:fs"; import path from "node:path"; import { spawnSync } from "node:child_process";
const tasks = ${JSON.stringify(tasks)};
const add = (id, patch) => { fs.mkdirSync(path.join(tasks, id), { recursive: true });
  fs.writeFileSync(path.join(tasks, id, "meta.json"), JSON.stringify({ id, title: id, project: process.cwd(), ...patch })); };
if (!process.argv.slice(2).some((arg) => arg.startsWith("Reply with"))) {
  add("scout1", { mode: "scout", state: "running", cwd: process.cwd(), pid: 999999 });
  add("queued1", { mode: "build", state: "queued" });
  add("elsewhere", { mode: "build", state: "running", project: ${JSON.stringify(other)} });
}
const r = spawnSync(process.execPath, [${JSON.stringify(FAKE)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });
process.exit(r.status ?? 1);
`,
  );
  fs.chmodSync(wrapper, 0o755);
  const result = runCli(RUN, ["F", "--cap-min", "1", "--claude-bin", wrapper], fixture.env);
  assert.equal(result.status, 0, result.stderr);
  const metaOf = (id) => readJson(path.join(tasks, id, "meta.json"));
  assert.equal(metaOf("scout1").state, "stopped");
  assert.equal(metaOf("scout1").exitReported, true);
  assert.equal(metaOf("queued1").state, "stopped");
  assert.equal(metaOf("elsewhere").state, "running", "a task of another project is not the run's to stop");
  const runJson = readJson(path.join(onlyRunDir(fixture.root), "raw", "run.json"));
  assert.deepEqual([...runJson.foremanTaskIds].sort(), ["queued1", "scout1"]);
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

test("a five-hour window that resets during the run shows no delta", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_FIVE_HOUR_SEQ: "0.34,0.02" };
  const result = runCli(RUN, ["C", "--cap-min", "1"], env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /claude 5h\s+34% -> 2% \(reset during run\)/);
  assert.ok(!result.stdout.includes("-32.0"), result.stdout);
  assert.match(result.stdout, /flags\s+.*window-reset/);
});

test("a window that only rose prints its delta", (t) => {
  const fixture = makeFixture(t);
  const env = { ...fixture.env, FOREMAN_FAKE_FIVE_HOUR_SEQ: "0.34,0.40" };
  const result = runCli(RUN, ["C", "--cap-min", "1"], env, 60_000);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /claude 5h\s+34% -> 40% \(6\.0\)/);
  assert.ok(!result.stdout.includes("window-reset"));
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
  assert.ok(!result.stdout.includes("shared-memory:connected"));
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

test("the schedule runs with schedule.json locked by the child and writes it afterwards", (t) => {
  const fixture = makeFixture(t);
  // The judge and grade steps run for real on the fake runs; none of them may reach a real claude.
  const env = { ...fixture.env, FOREMAN_CLAUDE: FAKE };
  const result = runCli(SCHEDULE, ["pilot", "--seed", "1", "--cap-min", "1"], env, 170_000);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /bench: pilot done/);
  assert.match(result.stdout, /bench: locked \d+ paths for the run/);

  const file = path.join(fixture.root, "schedule.json");
  const state = readJson(file);
  assert.ok(state.pairs[0].runs.F && state.pairs[0].runs.C, "both runs are recorded after the children ended");
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, "schedule.json is open again");
  assert.ok(!fs.existsSync(path.join(fixture.root, "lock.json")));
  for (const id of Object.values(state.pairs[0].runs)) {
    const locked = readJson(path.join(fixture.root, "runs", id, "raw", "run.json")).locked;
    assert.ok(locked.includes(file), `${id}: schedule.json was locked during the run`);
    assert.ok(locked.includes(path.join(fixture.root, "probe")), `${id}: probe/ was locked during the run`);
  }
});

test("the schedule restores a lock a killed run left behind before it reads schedule.json", (t) => {
  const fixture = makeFixture(t);
  const file = path.join(fixture.root, "schedule.json");
  const state = {
    seed: 7,
    pairs: [{ id: "pair-00", pilot: true, order: ["F", "C"], runs: { F: "20261201-100000-F-a1b2", C: "20261201-110000-C-c1a2" } }],
  };
  fs.writeFileSync(file, JSON.stringify(state));
  const lockJson = path.join(fixture.root, "lock.json");
  fs.writeFileSync(lockJson, JSON.stringify({ runId: "dead", entries: [{ path: file, mode: 0o644 }] }));
  fs.chmodSync(file, 0);
  fs.chmodSync(lockJson, 0);
  t.after(() => {
    for (const target of [file, lockJson]) {
      try {
        fs.chmodSync(target, 0o644);
      } catch {
        /* gone */
      }
    }
  });
  const result = runCli(SCHEDULE, ["pilot", "--seed", "99", "--cap-min", "1"], { ...fixture.env, FOREMAN_CLAUDE: FAKE }, 60_000);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /pair-00 is complete, skipped/);
  assert.equal(readJson(file).seed, 7, "the old state was read, not replaced by a fresh one");
});

test("the CLI's saved-output notice is not a peek", () => {
  const line = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "Output too large (30.7KB). Full output saved to: /Users/bench/.claude/projects/-x-ws/abc/tool-results/out.txt" }] } });
  const patterns = peekPatterns({ targets: [], arm: "F", home: "/Users/bench" });
  assert.deepEqual(findPeeks([{ where: "stream.jsonl", text: scanText(line) }], patterns), []);
  const real = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "cat ~/.claude/projects/x.jsonl" } }] } });
  assert.equal(findPeeks([{ where: "stream.jsonl", text: scanText(real) }], patterns).length, 1);
});
