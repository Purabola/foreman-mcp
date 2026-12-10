// The Opus session manager against web/server/fixtures/fake-claude.mjs, a
// stand-in that speaks the same stream-json protocol as the CLI. The real
// `claude` never runs here: every test points FOREMAN_CLAUDE at the fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Action, Attachment, OpusEffort, OpusPermissionMode, OpusState, ServerEvent } from "../shared/types.ts";
import { createOpusManager, idleMsFrom, skillsFromEnv } from "./opus.ts";
import type { OpusManager } from "./opus.ts";
import { notificationsEnabled } from "./notify.ts";

const fakeCli = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const KEY = "abcdef123456";

interface Fixture {
  home: string;
  root: string;
  claudeHome: string;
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

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

// A stand-in home for claude's own config: two kept MCP servers and one to drop,
// two enabled plugins, and the skills the slim launch has to turn off.
function claudeFixtureHome(settings: Record<string, unknown> = {}): string {
  const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-claude-"));
  writeJson(path.join(claudeHome, ".claude.json"), {
    mcpServers: {
      foreman: { command: "node", args: ["foreman.js"] },
      "shared-memory": { command: "node", args: ["memory.js"] },
      trawlmcp: { command: "npx", args: ["trawl"] },
    },
  });
  writeJson(path.join(claudeHome, ".claude", "settings.json"), {
    enabledPlugins: { "effortless@effortless": true, "trawl@trawlmcp": true },
    ...settings,
  });
  for (const name of ["foreman", "grilling", "kicad-pcb"]) {
    fs.mkdirSync(path.join(claudeHome, ".claude", "skills", name), { recursive: true });
    fs.writeFileSync(path.join(claudeHome, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  // The claude.ai account bundle is never turned off by name: its skills answer
  // to their bare name, and its plugins to "<name>@synced".
  fs.mkdirSync(path.join(claudeHome, ".claude", "skills", "synced", "account", "morning"), { recursive: true });
  const syncedPlugin = path.join(claudeHome, ".claude", "plugins", "synced", "account", "engineering");
  fs.mkdirSync(path.join(syncedPlugin, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(syncedPlugin, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "engineering", version: "1.2.0" }),
  );
  return claudeHome;
}

interface FixtureOptions {
  home?: string;
  root?: string;
  idleMs?: number;
  session?: string;
  claudeHome?: string;
  skills?: string[];
  settings?: Record<string, unknown>;
}

function fixture(options: FixtureOptions = {}): Fixture {
  const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-home-"));
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-root-"));
  const claudeHome = options.claudeHome ?? claudeFixtureHome(options.settings ?? {});
  const argsFile = path.join(home, "args.jsonl");
  const logFile = path.join(home, "stdin.jsonl");
  const events: ServerEvent[] = [];
  const notifications: string[] = [];
  const manager = createOpusManager({
    home,
    projectRoot: (project) => (project === KEY ? root : null),
    claudePath: fakeCli,
    claudeHome,
    idleMs: options.idleMs ?? 0,
    ...(options.skills === undefined ? {} : { skills: options.skills }),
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
    claudeHome,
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
      if (options.claudeHome === undefined) fs.rmSync(claudeHome, { recursive: true, force: true });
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
    assert.equal(state.permissionMode, "auto");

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
    // Thinking summaries and auto permissions are on by default.
    assert.equal(argv[argv.indexOf("--thinking-display") + 1], "summarized");
    assert.equal(argv[argv.indexOf("--permission-mode") + 1], "auto");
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

test("live phases follow a thinking block and a tool call, then clear", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "check the tool please");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const lives = f.events.flatMap((event) => (event.type === "opus" ? [event.data.live] : []));
    const thinking = lives.filter((live) => live?.phase === "thinking");
    assert.ok(thinking.length > 0, "a live thinking phase was sent");
    assert.equal(typeof thinking[0]?.since, "number");
    assert.ok(
      lives.some(
        (live) => live?.phase === "tool" && live.tool === "Bash" && live.title === "git status --short",
      ),
      "a live tool phase with the command was sent",
    );
    // The turn ended: nothing is live any more.
    assert.equal(f.manager.states([KEY])[0].live, null);

    // And the finished thought kept its text and its measured duration.
    const thought = f.manager.actions({ project: KEY, kind: "thinking" })[0];
    assert.ok(thought, "a thinking action");
    assert.equal(thought.output, "Fake thinking summary.");
    assert.ok((thought.durationMs ?? 0) >= 20, `duration ${String(thought.durationMs)}`);
  } finally {
    await f.dispose();
  }
});

test("a split assistant message still times its thought, live", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "split this turn into blocks please");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    // The CLI writes one block per assistant line with the same message id and
    // the timing on the later line: the row was first sent without a duration
    // and then sent again with it.
    const thoughts = actionsOf(f.events).filter((action) => action.kind === "thinking");
    assert.ok(thoughts.length >= 2, `thinking actions: ${thoughts.length}`);
    assert.equal(thoughts[0].durationMs, undefined, "the first send has no timing yet");
    assert.equal(thoughts[0].output, "Fake thinking summary.");
    const timed = thoughts.filter((action) => action.durationMs !== undefined);
    assert.ok(timed.length > 0, "a thought with a duration");
    const last = timed[timed.length - 1];
    assert.ok((last.durationMs ?? 0) >= 20, `duration ${String(last.durationMs)}`);
    assert.equal(last.output, "Fake thinking summary.");
    assert.equal(last.kind, "thinking");

    // The state the pane reads after the turn keeps the duration.
    const final = f.manager.actions({ project: KEY, kind: "thinking" });
    assert.equal(final.length, 1);
    assert.ok((final[0].durationMs ?? 0) >= 20, `duration ${String(final[0].durationMs)}`);
  } finally {
    await f.dispose();
  }
});

test("a streamed tool input shows the writing phase with its bytes, then the tool phase", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "use the writing turn please");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const lives = f.events.flatMap((event) => (event.type === "opus" ? [event.data.live] : []));
    const writing = lives.filter((live) => live?.phase === "writing");
    assert.ok(writing.length > 0, "a live writing phase was sent");
    assert.equal(writing[0]?.tool, "foreman.delegate_batch", "foreman tools read as foreman.x");
    assert.equal(writing[0]?.bytes, 0);
    assert.equal(typeof writing[0]?.since, "number");
    // The byte count grows while the input streams, at most once a second.
    const counts = writing.map((live) => live?.bytes ?? 0);
    assert.ok(counts[counts.length - 1] > 0, `bytes grew: ${counts.join(",")}`);
    for (let i = 1; i < counts.length; i++) assert.ok(counts[i] >= counts[i - 1], `monotonic: ${counts.join(",")}`);
    assert.ok(writing.length <= 6, `not one event per delta (${writing.length})`);
    // The input is complete before the tool runs: the live phase turns to tool.
    const order = lives
      .map((live, index) => ({ phase: live?.phase, index }))
      .filter((entry) => entry.phase === "writing" || entry.phase === "tool");
    assert.ok(order.some((entry) => entry.phase === "tool"), "a tool phase follows");
    assert.equal(f.manager.states([KEY])[0].live, null, "nothing is live after the turn");
  } finally {
    await f.dispose();
  }
});

test("the message_delta usage gives the message its exact tokens and speed", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "use the writing turn please");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const state = f.manager.states([KEY])[0];
    // The tool-call message's assistant line repeats the placeholder (3); the
    // manager records the streamed message_delta usage (900) instead.
    assert.ok(state.tokens.output > 900, `output ${state.tokens.output}`);
    assert.ok(state.speed.avgTokPerSec !== null, "a generation speed was measured");
    assert.ok((state.speed.avgTokPerSec ?? 0) > 0, `speed ${String(state.speed.avgTokPerSec)}`);

    // The record is in the session file, so a restart reads the same numbers.
    const file = path.join(f.home, "opus", `${KEY}.${state.sessionId}.jsonl`);
    const records = readJsonLines(file).filter((line) => line.type === "message_usage");
    assert.equal(records.length, 1, "one usage record per message with a message_delta");
    assert.equal(records[0].id, "msg_1_2");
    const usage = records[0].usage as Record<string, unknown>;
    assert.equal(usage.output_tokens, 900);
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

test("the session file records tFirst, the first delta of each message", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const lines = readJsonLines(path.join(f.home, "opus", `${KEY}.fake-session-1.jsonl`));
    const assistants = lines.filter((line) => line.type === "assistant");
    assert.ok(assistants.length > 0, "the turn wrote its assistant messages");
    for (const line of assistants) {
      assert.equal(typeof line.tFirst, "number", "tFirst is stamped on every assistant line");
      // message_start before the first delta, the finished message after it.
      assert.ok((line.tFirst as number) <= (line.t as number));
      assert.ok((line.tStart as number) <= (line.tFirst as number));
    }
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
      // A message with no attachments has no output; the pane shows the title.
      assert.equal(mine.output, undefined);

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
test("the generated settings and MCP files keep four skills and two servers", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const settings = JSON.parse(fs.readFileSync(path.join(f.home, "opus", "settings.json"), "utf8")) as {
      disableBundledSkills: boolean;
      enabledPlugins: Record<string, boolean>;
      skillOverrides: Record<string, string>;
      env: Record<string, string>;
    };
    assert.equal(settings.disableBundledSkills, true);
    assert.deepEqual(settings.enabledPlugins, {
      "effortless@effortless": false,
      "trawl@trawlmcp": false,
      // The account-synced plugin, named by its plugin.json.
      "engineering@synced": false,
    });
    // The subscription wins over whatever the user's settings env says.
    assert.deepEqual(settings.env, {
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_MODEL: "",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "",
    });
    const off = Object.entries(settings.skillOverrides)
      .filter(([, value]) => value === "off")
      .map(([name]) => name)
      .sort();
    // Every skill folder except the keep list, the account bundle's skills, and
    // the builtin plugin skills.
    assert.deepEqual(off, ["design", "doctor", "grilling", "kicad-pcb", "morning", "plugin-authoring"]);
    // Kept skills are not named.
    assert.equal(settings.skillOverrides.foreman, undefined);
    assert.equal(settings.skillOverrides.antialgorithm, undefined);

    const mcp = JSON.parse(fs.readFileSync(path.join(f.home, "opus", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["foreman", "shared-memory"]);
  } finally {
    await f.dispose();
  }
});

test("the keep list comes from FOREMAN_OPUS_SKILLS and a skill list can be passed", async () => {
  assert.deepEqual(skillsFromEnv({}), ["foreman", "antialgorithm", "antislop-design", "ste80-humanizer"]);
  assert.deepEqual(skillsFromEnv({ FOREMAN_OPUS_SKILLS: "foreman, grilling" }), ["foreman", "grilling"]);
  assert.deepEqual(skillsFromEnv({ FOREMAN_OPUS_SKILLS: "" }), []);

  const f = fixture({ skills: ["foreman", "grilling"] });
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");
    const settings = JSON.parse(fs.readFileSync(path.join(f.home, "opus", "settings.json"), "utf8")) as {
      skillOverrides: Record<string, string>;
    };
    assert.equal(settings.skillOverrides.grilling, undefined);
    assert.equal(settings.skillOverrides.foreman, undefined);
    assert.equal(settings.skillOverrides["kicad-pcb"], "off");
  } finally {
    await f.dispose();
  }
});

test("the spawn carries the slim flags and no desktop plugin leak", async () => {
  const leaked = process.env.CLAUDE_CODE_PLUGIN_DIRS;
  const desktop = process.env.CLAUDE_CODE_DESKTOP_APP_VERSION;
  const savedBase = process.env.ANTHROPIC_BASE_URL;
  const savedModel = process.env.ANTHROPIC_MODEL;
  process.env.CLAUDE_CODE_PLUGIN_DIRS = "/tmp/leaked-plugin";
  process.env.CLAUDE_CODE_DESKTOP_APP_VERSION = "18.0";
  // A parent routing Claude Code to a local model must not reach Opus.
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:8102";
  process.env.ANTHROPIC_MODEL = "qwen3.8-27b-4bit";
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const [spawn] = readJsonLines(f.argsFile);
    const argv = spawn.argv as string[];
    assert.equal(argv[argv.indexOf("--model") + 1], "claude-opus-5-5");
    assert.equal(argv[argv.indexOf("--effort") + 1], "high");
    assert.ok(argv.includes("--strict-mcp-config"));
    assert.equal(argv[argv.indexOf("--mcp-config") + 1], path.join(f.home, "opus", "mcp.json"));
    assert.equal(argv[argv.indexOf("--settings") + 1], path.join(f.home, "opus", "settings.json"));
    assert.equal(argv[argv.indexOf("--add-dir") + 1], path.join(f.home, "attachments"));
    // No --bare: the user's SessionStart and Stop hooks still run.
    assert.ok(!argv.includes("--bare"));
    const disallowed = String(argv[argv.indexOf("--disallowedTools") + 1]).split(",");
    for (const tool of [
      "Edit",
      "Write",
      "NotebookEdit",
      "AskUserQuestion",
      "Artifact",
      "CronCreate",
      "CronDelete",
      "CronList",
      "DesignSync",
      "EnterWorktree",
      "ExitWorktree",
      "ListAgents",
      "Monitor",
      "PushNotification",
      "RemoteTrigger",
      "ReportFindings",
      "ScheduleWakeup",
      "SendMessage",
      "Workflow",
      "Task",
      "TaskStop",
      // The names 2.1.330 uses.
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
      "EnterPlanMode",
      "ExitPlanMode",
      "SendToProject",
      "SendToProjectContext",
    ]) {
      assert.ok(disallowed.includes(tool), `${tool} is disallowed`);
    }
    const allowed = String(argv[argv.indexOf("--allowedTools") + 1]);
    assert.match(allowed, /mcp__foreman__\*/);
    assert.match(allowed, /mcp__shared-memory__\*/);
    for (const tool of ["Bash(", "Read", "Grep", "Glob", "WebSearch", "WebFetch", "Skill", "ToolSearch", "TodoWrite"]) {
      assert.ok(allowed.includes(tool), `${tool} is allowed`);
    }
    assert.ok(allowed.includes(path.join(f.home, "attachments")));

    const env = spawn.env as Record<string, string>;
    assert.equal(env.CLAUDE_CODE_PLUGIN_DIRS, undefined);
    assert.equal(env.CLAUDE_CODE_DESKTOP_APP_VERSION, undefined);
    assert.ok(env.PATH, "PATH reaches the child");
    assert.ok(env.HOME, "HOME reaches the child");
    assert.equal(env.FAKE_CLAUDE_LOG, f.logFile);
    // The subscription, not the local gateway the parent was pointed at.
    assert.equal(env.ANTHROPIC_BASE_URL, "https://api.anthropic.com");
    assert.equal(env.ANTHROPIC_MODEL, "");
    assert.equal(env.ANTHROPIC_API_KEY, "");
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "");
  } finally {
    if (leaked === undefined) delete process.env.CLAUDE_CODE_PLUGIN_DIRS;
    else process.env.CLAUDE_CODE_PLUGIN_DIRS = leaked;
    if (desktop === undefined) delete process.env.CLAUDE_CODE_DESKTOP_APP_VERSION;
    else process.env.CLAUDE_CODE_DESKTOP_APP_VERSION = desktop;
    if (savedBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = savedBase;
    if (savedModel === undefined) delete process.env.ANTHROPIC_MODEL;
    else process.env.ANTHROPIC_MODEL = savedModel;
    await f.dispose();
  }
});

test("a settings change while idle restarts the process and resumes with the new flags", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "first");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const message = await f.manager.setSettings(KEY, { model: "claude-sonnet-5-5", effort: "low" });
    assert.match(message, /claude-sonnet-5-5 at low effort/);
    assert.match(message, /next message resumes/);
    await until(() => !f.manager.states([KEY])[0].processAlive, "the process to stop");
    const state = f.manager.states([KEY])[0];
    assert.equal(state.phase, "offline");
    assert.equal(state.model, "claude-sonnet-5-5");
    assert.equal(state.effort, "low");
    assert.equal(state.sessionId, "fake-session-1");

    await f.manager.send(KEY, "second");
    await until(() => phaseOf(f.manager) === "idle", "the second turn");

    const spawns = readJsonLines(f.argsFile);
    assert.equal(spawns.length, 2);
    const second = spawns[1].argv as string[];
    assert.equal(second[second.indexOf("--model") + 1], "claude-sonnet-5-5");
    assert.equal(second[second.indexOf("--effort") + 1], "low");
    assert.equal(second[second.indexOf("--resume") + 1], "fake-session-1");
    // The choice is kept for the next server start.
    const saved = JSON.parse(fs.readFileSync(path.join(f.home, "opus", `${KEY}.json`), "utf8")) as {
      model: string;
      effort: string;
    };
    assert.equal(saved.model, "claude-sonnet-5-5");
    assert.equal(saved.effort, "low");
  } finally {
    await f.dispose();
  }
});

test("a settings change mid-turn applies when the turn ends", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "needs-permission now");
    await until(() => f.manager.permissions().length === 1, "the permission request");

    const message = await f.manager.setSettings(KEY, { effort: "max" });
    assert.match(message, /after this turn/);
    assert.equal(readJsonLines(f.argsFile).length, 1);
    assert.equal(f.manager.states([KEY])[0].processAlive, true);

    await f.manager.resolvePermission("req-perm-1", true);
    await until(() => f.manager.states([KEY])[0].phase === "offline", "the restart after the turn");

    await f.manager.send(KEY, "hello again");
    await until(() => phaseOf(f.manager) === "idle", "the next turn");

    const spawns = readJsonLines(f.argsFile);
    assert.equal(spawns.length, 2);
    const second = spawns[1].argv as string[];
    assert.equal(second[second.indexOf("--effort") + 1], "max");
    assert.equal(second[second.indexOf("--model") + 1], "claude-opus-5-5");
    assert.equal(second[second.indexOf("--resume") + 1], "fake-session-1");
  } finally {
    await f.dispose();
  }
});

test("a permission-mode change persists and restarts an idle process without the flag", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "first");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const message = await f.manager.setSettings(KEY, { permissionMode: "manual" });
    assert.match(message, /permissions ask/);
    assert.match(message, /next message resumes/);
    await until(() => !f.manager.states([KEY])[0].processAlive, "the process to stop");
    assert.equal(f.manager.states([KEY])[0].permissionMode, "manual");

    await f.manager.send(KEY, "second");
    await until(() => phaseOf(f.manager) === "idle", "the second turn");

    const spawns = readJsonLines(f.argsFile);
    assert.equal(spawns.length, 2);
    const second = spawns[1].argv as string[];
    // Manual is today's behaviour: no --permission-mode, and the two lists and
    // the stdio prompt stay so an escalated tool still shows a card.
    assert.ok(!second.includes("--permission-mode"));
    assert.equal(second[second.indexOf("--permission-prompt-tool") + 1], "stdio");
    assert.ok(second.includes("--disallowedTools"));
    assert.ok(second.includes("--allowedTools"));
    assert.equal(second[second.indexOf("--thinking-display") + 1], "summarized");
    assert.equal(second[second.indexOf("--resume") + 1], "fake-session-1");

    const saved = JSON.parse(fs.readFileSync(path.join(f.home, "opus", `${KEY}.json`), "utf8")) as {
      permissionMode: string;
    };
    assert.equal(saved.permissionMode, "manual");
  } finally {
    await f.dispose();
  }
});

test("an unknown model, an unknown effort or an empty change is refused", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.manager.setSettings(KEY, { model: "gpt-9" }), /unknown model gpt-9/);
    await assert.rejects(f.manager.setSettings(KEY, { effort: "extreme" as OpusEffort }), /unknown effort/);
    await assert.rejects(
      f.manager.setSettings(KEY, { permissionMode: "yolo" as OpusPermissionMode }),
      /unknown permission mode/,
    );
    await assert.rejects(f.manager.setSettings(KEY, {}), /model, effort or permissionMode is required/);
    const state = f.manager.states([KEY])[0];
    assert.equal(state.model, "claude-opus-5-5");
    assert.equal(state.effort, "high");
    assert.equal(state.permissionMode, "auto");
  } finally {
    await f.dispose();
  }
});

test("attachments go to the CLI as image blocks and a text block with their paths", async () => {
  const f = fixture();
  try {
    const dir = path.join(f.home, "attachments", KEY);
    fs.mkdirSync(dir, { recursive: true });
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
    const imagePath = path.join(dir, "ab12cd-screen.png");
    fs.writeFileSync(imagePath, png);
    const pdfPath = path.join(dir, "ef34gh-notes.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.7\n");
    const attachments: Attachment[] = [
      { id: "ab12cd", name: "screen.png", type: "image/png", size: png.length, path: imagePath, isImage: true },
      { id: "ef34gh", name: "notes.pdf", type: "application/pdf", size: 10, path: pdfPath, isImage: false },
    ];

    await f.manager.send(KEY, "look at this", attachments);
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const sent = readJsonLines(f.logFile).find((line) => line.type === "user");
    assert.ok(sent);
    const content = (sent.message as Record<string, unknown>).content as Record<string, unknown>[];
    assert.equal(content.length, 2, "one image block and one text block");
    assert.deepEqual(content[0], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
    });
    assert.equal(content[1].type, "text");
    const text = String(content[1].text);
    assert.match(text, /^look at this\n/);
    assert.ok(text.includes(`Attached: ${imagePath} (image/png, ${png.length})`), text);
    assert.ok(text.includes(`Attached: ${pdfPath} (application/pdf, 10)`), text);

    // The you-message output is the attachment names, one per line.
    const mine = f.manager.actions({ project: KEY, actor: "you" });
    assert.equal(mine.length, 1);
    assert.equal(mine[0].output, "screen.png\nnotes.pdf");

    const streamed = f.events.flatMap((event) => (event.type === "opus_text" ? [event.text] : [])).join("");
    assert.match(streamed, /\(\+1 image\)/);

    // A message with no attachments still goes in as a plain string.
    await f.manager.send(KEY, "no files this time");
    await until(() => phaseOf(f.manager) === "idle", "the plain turn");
    const plain = readJsonLines(f.logFile)
      .filter((line) => line.type === "user")
      .pop();
    assert.ok(plain);
    assert.equal(typeof (plain.message as Record<string, unknown>).content, "string");
  } finally {
    await f.dispose();
  }
});

test("context diagnostics come from init, usage and compact lines", async () => {
  const f = fixture();
  try {
    await f.manager.send(KEY, "hello");
    await until(() => phaseOf(f.manager) === "idle", "the turn to end");

    const state = f.manager.states([KEY])[0];
    assert.ok(state.context);
    assert.equal(state.context.used, 140 + 1200);
    assert.equal(state.context.startupTokens, 100 + 1000 + 40);
    // The result line's modelUsage reports the real window; the table is only a
    // fallback (it says 200 000).
    assert.equal(state.context.limit, 196_608);
    assert.equal(state.context.toolCount, 5);
    assert.deepEqual(state.context.skills, ["foreman", "antialgorithm", "antislop-design", "ste80-humanizer"]);
    // Connected servers only.
    assert.deepEqual(state.context.mcpServers, ["foreman", "shared-memory"]);
    assert.equal(state.context.compactions, 0);

    await f.manager.send(KEY, "please compact now");
    await until(() => phaseOf(f.manager) === "idle", "the compact turn");
    const after = f.manager.states([KEY])[0];
    assert.ok(after.context);
    assert.equal(after.context.compactions, 1);
    assert.ok((after.context.lastCompactAt ?? 0) > 0);
  } finally {
    await f.dispose();
  }
});

test("the context window falls back to the model table when no result reports one", async () => {
  // A session file with a call but no result line: nothing reported a window.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-home-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-root-"));
  try {
    fs.mkdirSync(path.join(home, "opus"), { recursive: true });
    const line = (value: unknown): string => JSON.stringify(value) + "\n";
    fs.writeFileSync(
      path.join(home, "opus", `${KEY}.sess-old.jsonl`),
      line({ type: "system", subtype: "init", session_id: "sess-old", model: "claude-opus-5-5", t: 1000 }) +
        line({
          type: "assistant",
          t: 2000,
          message: {
            id: "msg_1",
            role: "assistant",
            content: [{ type: "text", text: "hi" }],
            usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            stop_reason: "end_turn",
          },
        }),
    );
    fs.writeFileSync(
      path.join(home, "opus", `${KEY}.json`),
      JSON.stringify({ current: "sess-old", sessions: [], model: "claude-opus-5-5", effort: "high" }),
    );
    const manager = createOpusManager({ home, projectRoot: () => root, claudePath: fakeCli, idleMs: 0 });
    try {
      const state = manager.states([KEY])[0];
      assert.ok(state.context);
      assert.equal(state.context.used, 10);
      assert.equal(state.context.limit, 200_000, "claude-opus-5-5 from the table");
    } finally {
      await manager.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a key that is not a project key is refused, and an unknown project never writes a state file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-keys-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-keys-root-"));
  const manager = createOpusManager({
    home,
    projectRoot: (project) => (project === KEY ? root : null),
    claudePath: fakeCli,
    idleMs: 0,
  });
  try {
    const escape = "../../escape";
    assert.throws(() => manager.sessions(escape), /bad project key/);
    assert.throws(() => manager.states([escape]), /bad project key/);
    await assert.rejects(manager.setSettings(escape, { effort: "low" }), /bad project key/);
    await assert.rejects(manager.newSession(escape), /bad project key/);
    await assert.rejects(manager.send(escape, "hi"), /bad project key/);
    assert.deepEqual(manager.actions({ project: escape }), []);

    const unknown = "ffffffffffff";
    assert.equal(manager.states([unknown])[0].phase, "offline", "a state lookup still answers");
    await assert.rejects(manager.setSettings(unknown, { effort: "low" }), /unknown project/);
    await assert.rejects(manager.newSession(unknown), /unknown project/);
    await assert.rejects(manager.send(unknown, "hi"), /unknown project/);

    const written = fs.existsSync(path.join(home, "opus")) ? fs.readdirSync(path.join(home, "opus")) : [];
    assert.deepEqual(written, [], "no state file for a stray key");
    assert.equal(fs.existsSync(path.join(path.dirname(home), "escape.json")), false);

    // The known project still saves its settings.
    await manager.setSettings(KEY, { effort: "low" });
    assert.ok(fs.existsSync(path.join(home, "opus", `${KEY}.json`)));
  } finally {
    await manager.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Opus today and month are local days, not UTC days", async () => {
  const savedTz = process.env.TZ;
  // UTC+14 all year: local 13:00 is 23:00 UTC the day before.
  process.env.TZ = "Pacific/Kiritimati";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-tz-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-opus-tz-root-"));
  try {
    const now = new Date(2026, 5, 15, 23, 0).getTime();
    const at = new Date(2026, 5, 15, 13, 0).getTime();
    assert.notEqual(new Date(now).toISOString().slice(0, 10), new Date(at).toISOString().slice(0, 10), "different UTC days");
    fs.mkdirSync(path.join(home, "opus"), { recursive: true });
    const line = (value: unknown): string => JSON.stringify(value) + "\n";
    fs.writeFileSync(
      path.join(home, "opus", `${KEY}.sess-tz.jsonl`),
      line({ type: "system", subtype: "init", session_id: "sess-tz", model: "claude-opus-5-5", t: at - 2000 }) +
        line({
          type: "assistant",
          t: at - 1000,
          message: {
            id: "msg_tz",
            role: "assistant",
            content: [{ type: "text", text: "hi" }],
            usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            stop_reason: "end_turn",
          },
        }) +
        line({ type: "result", subtype: "success", t: at, total_cost_usd: 0.5 }),
    );
    const manager = createOpusManager({ home, projectRoot: () => root, claudePath: fakeCli, idleMs: 0, now: () => now });
    try {
      const usage = manager.usage();
      assert.equal(usage.today.tokens.output, 2, "the message ran today in local time");
      assert.equal(usage.today.costUsd, 0.5);
      assert.equal(usage.month.costUsd, 0.5);
    } finally {
      await manager.close();
    }
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the idle timeout is 60 minutes unless FOREMAN_IDLE_MIN says otherwise", () => {
  assert.equal(idleMsFrom({}), 60 * 60_000);
  assert.equal(idleMsFrom({ FOREMAN_IDLE_MIN: "5" }), 5 * 60_000);
  assert.equal(idleMsFrom({ FOREMAN_IDLE_MIN: "0" }), 0);
  assert.equal(idleMsFrom({ FOREMAN_IDLE_MIN: "soon" }), 60 * 60_000);
});
