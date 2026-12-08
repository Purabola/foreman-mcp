// The Opus session manager against web/server/fixtures/fake-claude.mjs, a
// stand-in that speaks the same stream-json protocol as the CLI. The real
// `claude` never runs here: every test points FOREMAN_CLAUDE at the fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Action, OpusState, ServerEvent } from "../shared/types.ts";
import { createOpusManager } from "./opus.ts";
import type { OpusManager } from "./opus.ts";
import { notificationsEnabled } from "./notify.ts";

const fakeCli = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const KEY = "abcdef123456";

interface Fixture {
  home: string;
  root: string;
  argsFile: string;
  logFile: string;
  events: ServerEvent[];
  notifications: string[];
  manager: OpusManager;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readJsonLines(file: string): Record<string, unknown>[] {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null) lines.push(value as Record<string, unknown>);
    } catch {
      /* a half-written line is not worth failing on */
    }
  }
  return lines;
}

function fixture(options: { home?: string; root?: string; idleMs?: number; session?: string } = {}): Fixture {
  const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-home-"));
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-root-"));
  const argsFile = path.join(home, "args.jsonl");
  const logFile = path.join(home, "stdin.jsonl");
  const events: ServerEvent[] = [];
  const notifications: string[] = [];
  const manager = createOpusManager({
    home,
    projectRoot: (project) => (project === KEY ? root : null),
    claudePath: fakeCli,
    idleMs: options.idleMs ?? 0,
    env: {
      FOREMAN_NOTIFY: "0",
      FAKE_CLAUDE_ARGS: argsFile,
      FAKE_CLAUDE_LOG: logFile,
      FAKE_CLAUDE_SESSION: options.session ?? "fake-session-1",
    },
    notify: (title, body) => {
      notifications.push(`${title}: ${body}`);
    },
  });
  const unsubscribe = manager.subscribe((event) => events.push(event));
  const stop = async (): Promise<void> => {
    unsubscribe();
    await manager.close();
  };
  return {
    home,
    root,
    argsFile,
    logFile,
    events,
    notifications,
    manager,
    stop,
    async dispose(): Promise<void> {
      await stop();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function phaseOf(manager: OpusManager): string {
  return manager.states([KEY])[0]?.phase ?? "missing";
}

function actionsOf(events: ServerEvent[]): Action[] {
  return events.flatMap((event) => (event.type === "action" ? [event.data] : []));
}

test("send starts Claude Code and streams a whole turn", async () => {
  const f = fixture();
  try {
    assert.equal(await f.manager.send(KEY, "hello there"), "Sent to Opus.");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const state: OpusState = f.manager.states([KEY])[0];
    assert.equal(state.sessionId, "fake-session-1");
    assert.equal(state.phase, "idle");
    assert.equal(state.model, "claude-opus-5-5");

    const mine = actionsOf(f.events).filter((action) => action.actor === "you");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].kind, "message");
    assert.equal(mine[0].title, "hello there");
    assert.equal(mine[0].project, KEY);

    const streamed = f.events.flatMap((event) => (event.type === "opus_text" ? [event.text] : [])).join("");
    assert.ok(streamed.startsWith("Fake Opus heard you: hello there"), streamed);
    assert.match(streamed, /Done\.$/);

    const phases = f.events.flatMap((event) => (event.type === "opus" ? [event.data.phase] : []));
    assert.ok(phases.includes("thinking"), `thinking in ${phases.join(",")}`);
    assert.ok(phases.includes("idle"), `idle in ${phases.join(",")}`);

    const opusActions = actionsOf(f.events).filter((action) => action.actor === "opus");
    assert.ok(opusActions.some((action) => action.kind === "message" && action.title.startsWith("Fake Opus heard you")));
  } finally {
    await f.dispose();
  }
});

test("the spawned command carries the tested flags and the project root", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const spawns = readJsonLines(f.argsFile);
    assert.equal(spawns.length, 1);
    const argv = spawns[0].argv as string[];
    assert.equal(fs.realpathSync(String(spawns[0].cwd)), fs.realpathSync(f.root));
    for (const flag of ["-p", "--input-format", "--output-format", "--include-partial-messages", "--permission-prompt-tool"]) {
      assert.ok(argv.includes(flag), `${flag} is passed`);
    }
    assert.ok(argv.includes("--append-system-prompt"));
    assert.ok(argv.includes("--disallowedTools"));
    assert.match(argv.join(" "), /AskUserQuestion/);
    const allowed = argv[argv.indexOf("--allowedTools") + 1];
    assert.match(allowed, /mcp__foreman__\*/);
    assert.match(allowed, /Bash\(git status:\*\)/);
    assert.match(allowed, /Bash\(npm test:\*\)/);
    assert.match(allowed, /npx tsc/);
    // `find` stays out of the pre-allowed rules: -exec and -delete change files.
    assert.ok(!/Bash\(find/.test(allowed), `find is not pre-allowed (${allowed})`);
    // First process of a new session: no --resume.
    assert.ok(!argv.includes("--resume"));
  } finally {
    await f.dispose();
  }
});

test("a permission request round trip allows the tool with its own input", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "this needs-permission please");
    await until(() => f.manager.permissions().length === 1, "the permission request");

    const [request] = f.manager.permissions();
    assert.equal(request.id, "req-perm-1");
    assert.equal(request.tool, "Bash");
    assert.equal(request.project, KEY);
    assert.equal(request.description, "Create empty spike file");
    assert.deepEqual(request.input, { command: "touch spike-file.txt", description: "Create empty spike file" });
    assert.equal(phaseOf(f.manager), "needs_permission");
    assert.ok(f.events.some((event) => event.type === "permission" && event.data.id === "req-perm-1"));
    assert.ok(f.notifications.some((line) => line.startsWith("Opus needs a tool")));

    assert.equal(await f.manager.resolvePermission("req-perm-1", true), "Allowed Bash.");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end after allow");
    assert.equal(f.manager.permissions().length, 0);
    assert.ok(f.events.some((event) => event.type === "permission_resolved" && event.id === "req-perm-1"));

    const response = readJsonLines(f.logFile).find((line) => line.type === "control_response");
    assert.ok(response);
    const body = response.response as Record<string, unknown>;
    assert.equal(body.subtype, "success");
    assert.equal(body.request_id, "req-perm-1");
    const answer = body.response as Record<string, unknown>;
    assert.equal(answer.behavior, "allow");
    assert.deepEqual(answer.updatedInput, { command: "touch spike-file.txt", description: "Create empty spike file" });

    const permissionAction = actionsOf(f.events).find((action) => action.kind === "permission");
    assert.ok(permissionAction);
    assert.equal(permissionAction.title, "allowed Bash");
    assert.equal(permissionAction.status, "ok");
  } finally {
    await f.dispose();
  }
});

test("denying a permission sends a deny with the message", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "needs-permission now");
    await until(() => f.manager.permissions().length === 1, "the permission request");
    await f.manager.resolvePermission("req-perm-1", false, "Not on this project");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end after deny");

    const response = readJsonLines(f.logFile).find((line) => line.type === "control_response");
    assert.ok(response);
    const body = response.response as Record<string, unknown>;
    const answer = body.response as Record<string, unknown>;
    assert.equal(answer.behavior, "deny");
    assert.equal(answer.message, "Not on this project");
    assert.equal(answer.updatedInput, undefined);

    const permissionAction = actionsOf(f.events).find((action) => action.kind === "permission");
    assert.ok(permissionAction);
    assert.equal(permissionAction.title, "denied Bash");
    assert.equal(permissionAction.status, "error");
  } finally {
    await f.dispose();
  }
});

test("the next process after an idle kill resumes the session", async () => {
  const f = fixture({ idleMs: 60 });
  try {
    await f.manager.send(KEY, "first turn");
    await until(() => phaseOf(f.manager) === "offline", "the idle kill");
    const phases = f.events.flatMap((event) => (event.type === "opus" ? [event.data.phase] : []));
    assert.ok(phases.includes("idle"), `idle before offline in ${phases.join(",")}`);

    await f.manager.send(KEY, "second turn");
    await until(() => phaseOf(f.manager) === "idle", "the second turn");

    const spawns = readJsonLines(f.argsFile);
    assert.equal(spawns.length, 2);
    const second = spawns[1].argv as string[];
    const at = second.indexOf("--resume");
    assert.ok(at >= 0, "--resume is passed to the second process");
    assert.equal(second[at + 1], "fake-session-1");

    const mine = f.manager.actions({ project: KEY, actor: "you" });
    assert.deepEqual(
      mine.map((action) => action.id),
      ["opus:fake-session-1:user:1", "opus:fake-session-1:user:2"],
    );
  } finally {
    await f.dispose();
  }
});

test("tokens, speed and the rate limit are filled after a turn", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const state = f.manager.states([KEY])[0];
    assert.equal(state.tokens.input, 240);
    assert.equal(state.tokens.output, 18);
    assert.equal(state.tokens.cacheRead, 2200);
    assert.equal(state.tokens.cacheWrite, 40);
    assert.equal(state.apiEquivCostUsd, 0.0123);
    assert.equal(state.contextTokens, 140 + 1200);
    assert.ok(state.rateLimit?.fiveHour);
    assert.equal(state.rateLimit.fiveHour.utilization, 0.04);
    assert.equal(state.rateLimit.fiveHour.resetsAt, 1796764800 * 1000);
    assert.ok(state.rateLimit.sevenDay);
    assert.equal(state.rateLimit.sevenDay.resetsAt, 1796821200 * 1000);

    const usage = f.manager.usage();
    assert.equal(usage.today.tokens.output, 18);
    assert.equal(usage.today.tokens.cacheRead, 2200);
    assert.equal(usage.today.costUsd, 0.0123);
    assert.equal(usage.month.costUsd, 0.0123);
    assert.equal(usage.byProject[KEY].tokens.input, 240);
    assert.equal(usage.byProject[KEY].costUsd, 0.0123);
  } finally {
    await f.dispose();
  }
});

test("a turn that ends with a question leaves Opus asking you, and notifies", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "one question for you");
    await until(() => phaseOf(f.manager) === "asking_you", "the question phase");
    assert.equal(f.manager.states([KEY])[0].phase, "asking_you");
    assert.ok(f.notifications.some((line) => line.startsWith("Opus asked you a question")));
  } finally {
    await f.dispose();
  }
});

test("a failed process sets phase error with the stderr tail and keeps the session", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "please fail now");
    await until(() => phaseOf(f.manager) === "error", "the error phase");
    const state = f.manager.states([KEY])[0];
    assert.equal(state.phase, "error");
    assert.equal(state.sessionId, "fake-session-1");
    assert.match(state.lastError ?? "", /model rejected the request/);
  } finally {
    await f.dispose();
  }
});

test("interrupt sends SIGINT and keeps the session", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");
    assert.equal(await f.manager.interrupt(KEY), "Interrupted. The session is kept.");
    await until(() => phaseOf(f.manager) === "idle", "idle after the interrupt");
    assert.equal(f.manager.states([KEY])[0].sessionId, "fake-session-1");
  } finally {
    await f.dispose();
  }
});

test("a new session clears the current id and keeps the old file", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");
    await f.manager.newSession(KEY);

    const state = f.manager.states([KEY])[0];
    assert.equal(state.sessionId, null);
    assert.equal(state.phase, "offline");
    assert.equal(state.tokens.output, 0);

    const sessions = f.manager.sessions(KEY);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, "fake-session-1");
    assert.equal(sessions[0].current, false);
  } finally {
    await f.dispose();
  }
});

test("notifications can be switched off with FOREMAN_NOTIFY=0", () => {
  assert.equal(notificationsEnabled({ FOREMAN_NOTIFY: "0" }), false);
  assert.equal(notificationsEnabled({ FOREMAN_NOTIFY: "1" }), true);
  assert.equal(notificationsEnabled({}), true);
});

test("history, tokens and the session list survive a new manager", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-home-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-root-"));
  try {
    const first = fixture({ home, root });
    await first.manager.send(KEY, "keep this\nwith a second line");
    await until(() => phaseOf(first.manager) === "idle", "the turn to end");
    const before = first.manager.actions({ project: KEY });
    assert.ok(before.length >= 3);
    await first.stop();

    // A new manager over the same home: nothing runs, everything is read.
    const again = createOpusManager({
      home,
      projectRoot: () => root,
      claudePath: fakeCli,
      idleMs: 0,
      env: { FOREMAN_NOTIFY: "0" },
    });
    try {
      const state = again.states([KEY])[0];
      assert.equal(state.phase, "offline");
      assert.equal(state.sessionId, "fake-session-1");
      assert.equal(state.tokens.output, 18);
      assert.equal(state.apiEquivCostUsd, 0.0123);

      const rebuilt = again.actions({ project: KEY });
      assert.deepEqual(rebuilt.map((action) => action.id), before.map((action) => action.id));
      assert.deepEqual(rebuilt.map((action) => action.kind), before.map((action) => action.kind));
      const mine = rebuilt.find((action) => action.actor === "you");
      assert.ok(mine);
      assert.equal(mine.title, "keep this");
      assert.equal(mine.output, "with a second line");

      const sessions = again.sessions(KEY);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].current, true);
      assert.equal(sessions[0].firstMessage, "keep this");
      assert.ok(sessions[0].lastAt >= sessions[0].startedAt);
    } finally {
      await again.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});