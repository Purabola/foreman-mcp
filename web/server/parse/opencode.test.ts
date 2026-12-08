import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseOpencode, speedOf } from "./opencode.ts";
import type { OpencodeParse } from "./opencode.ts";

const CTX = { task: "tm1", project: "abcdef123456" };

function jsonl(...events: unknown[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

function tool(timestamp: number, id: string, name: string, state: Record<string, unknown>) {
  return { type: "tool_use", timestamp, part: { id, tool: name, state } };
}

const FIXTURE = readFileSync(new URL("./fixtures/events.jsonl", import.meta.url), "utf8");

test("one Action per tool call, deduped across its states", () => {
  const raw = jsonl(
    tool(1000, "call-1", "shell", { status: "pending", input: { command: "npm test" } }),
    tool(1500, "call-1", "shell", { status: "running", input: { command: "npm test" }, time: { start: 1000 } }),
    tool(2000, "call-1", "shell", {
      status: "completed",
      input: { command: "npm test" },
      output: "14 passed\n",
      time: { start: 1000, end: 2000 },
    }),
  );

  const { actions } = parseOpencode(raw, CTX);

  assert.equal(actions.length, 1);
  const [a] = actions;
  assert.equal(a.id, "call-1");
  assert.equal(a.at, 1000, "first timestamp wins");
  assert.equal(a.status, "ok", "last state wins");
  assert.equal(a.durationMs, 1000);
  assert.equal(a.title, "npm test");
  assert.equal(a.output, "14 passed");
  assert.equal(a.kind, "command");
  assert.equal(a.actor, "builder:tm1");
  assert.equal(a.task, "tm1");
  assert.equal(a.project, "abcdef123456");
});

test("pending and running calls show as running", () => {
  const raw = jsonl(
    tool(1000, "call-a", "shell", { status: "pending", input: { command: "sleep 1" } }),
    tool(1100, "call-b", "read", { status: "running", input: { path: "a.ts" } }),
  );
  const { actions } = parseOpencode(raw, CTX);
  assert.deepEqual(actions.map((a) => a.status), ["running", "running"]);
});

test("a command keeps only the last 40 lines of its output", () => {
  const output = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const raw = jsonl(tool(1000, "c1", "shell", { status: "completed", input: { command: "seq 50" }, output }));
  const [a] = parseOpencode(raw, CTX).actions;
  const lines = (a.output ?? "").split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines[0], "line 11");
  assert.equal(lines[39], "line 50");
});

// The shell tool starts in the task's worktree, so the `cd` builders like to
// put in front of every command is noise in the title.
const WT = "/Users/someone/Projects/app/.foreman/wt/tm1";

function commandAt(
  command: string,
  output: string | undefined,
  ctx: { task: string; project: string; cwd?: string } = CTX,
) {
  const raw = jsonl(tool(1000, "c1", "shell", { status: "completed", input: { command }, output }));
  return parseOpencode(raw, ctx).actions[0];
}

test("a leading cd into the task worktree is dropped from the title", () => {
  const quoted = commandAt(`cd "${WT}" && npm test`, "14 passed");
  assert.equal(quoted.title, "npm test");
  assert.equal(quoted.output, "14 passed", "real output wins over the command");

  const plain = commandAt(`cd ${WT};  npm run build`, "");
  assert.equal(plain.title, "npm run build");

  // Inside a folder of the worktree, not the root.
  const inside = commandAt(`cd ${WT}/web && npx tsc --noEmit`, "");
  assert.equal(inside.title, "npx tsc --noEmit");
});

test("a cd somewhere else stays in the title", () => {
  assert.equal(commandAt("cd /tmp && ls", "").title, "cd /tmp && ls");
  // Another task's worktree is not this task's.
  const other = "/Users/someone/Projects/app/.foreman/wt/tm2";
  assert.equal(commandAt(`cd ${other} && npm test`, "").title, `cd ${other} && npm test`);
  // A cwd that does not match, even when the text looks close.
  assert.equal(commandAt(`cd ${WT}2 && ls`, "", { ...CTX, cwd: WT }).title, `cd ${WT}2 && ls`);
  // A path that merely contains the task id is not the worktree.
  assert.equal(commandAt("cd /tmp/tm1 && ls", "").title, "cd /tmp/tm1 && ls");
});

test("the dropped cd is kept as the command line when there is no output", () => {
  const a = commandAt(`cd "${WT}" && npm test`, "");
  assert.equal(a.title, "npm test");
  assert.equal(a.output, `$ cd "${WT}" && npm test`);
  assert.equal(a.kind, "command");

  const b = commandAt(`cd ${WT} && npm test`, undefined);
  assert.equal(b.output, `$ cd ${WT} && npm test`);

  // Without a dropped prefix there is nothing to repeat.
  assert.equal(commandAt("npm test", "").output, undefined);
  // Whitespace-only output counts as no output.
  assert.equal(commandAt(`cd ${WT} && npm test`, "  \n").output, `$ cd ${WT} && npm test`);
});

test("the worktree from the task meta matches the cd even when it is elsewhere", () => {
  const cwd = "/Users/other/checkout";
  assert.equal(commandAt(`cd ${cwd} && npm test`, "", { ...CTX, cwd }).title, "npm test");
  assert.equal(commandAt(`cd ${cwd}/src && npm test`, "", { ...CTX, cwd }).title, "npm test");
  assert.equal(commandAt("cd /Users/other/checkout2 && npm test", "", { ...CTX, cwd }).title, "cd /Users/other/checkout2 && npm test");
});

test("foreman tools are skipped", () => {
  const raw = jsonl(
    tool(1000, "f1", "foreman.done", { status: "completed", input: { task_id: "tm1" }, output: "ok" }),
    tool(1001, "f2", "foreman_ask_architect", { status: "completed", input: { question: "why" } }),
    tool(1002, "f3", "mcp__foreman__report_progress", { status: "completed", input: { step: "x" } }),
    tool(1003, "s1", "shell", { status: "completed", input: { command: "ls" }, output: "a\nb" }),
  );
  const { actions } = parseOpencode(raw, CTX);
  assert.deepEqual(actions.map((a) => a.id), ["s1"]);
});

test("token, cost and model-time totals match a hand count", () => {
  const raw = jsonl(
    { type: "step_start", timestamp: 1000, part: { id: "s1" } },
    tool(1200, "c1", "read", { status: "completed", input: { path: "a.ts" } }),
    {
      type: "step_finish",
      timestamp: 3000,
      part: { cost: 0.5, tokens: { input: 100, output: 10, reasoning: 2, cache: { read: 5, write: 3 } } },
    },
    { type: "step_start", timestamp: 4000, part: { id: "s2" } },
    {
      type: "step_finish",
      timestamp: 4500,
      part: { cost: 0.25, tokens: { input: 200, output: 20, reasoning: 1, cache: { read: 7, write: 0 } } },
    },
  );

  const parsed = parseOpencode(raw, CTX);

  assert.deepEqual(parsed.tokens, { input: 300, output: 30, reasoning: 3, cacheRead: 12, cacheWrite: 3 });
  assert.equal(parsed.costUsd, 0.75);
  assert.equal(parsed.modelMs, 2500);
  assert.deepEqual(parsed.outputSamples, [
    { at: 3000, output: 10 },
    { at: 4500, output: 20 },
  ]);
  assert.deepEqual(parsed.steps, [
    { at: 3000, tokens: { input: 100, output: 10, reasoning: 2, cacheRead: 5, cacheWrite: 3 }, costUsd: 0.5 },
    { at: 4500, tokens: { input: 200, output: 20, reasoning: 1, cacheRead: 7, cacheWrite: 0 }, costUsd: 0.25 },
  ]);
  assert.equal(parsed.lastAt, 4500);
});

test("speedOf uses model time for the average and the last 60 s for the recent rate", () => {
  const now = 1_000_000;
  const p: Pick<OpencodeParse, "tokens" | "modelMs" | "outputSamples"> = {
    tokens: { input: 0, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    modelMs: 6000,
    outputSamples: [
      { at: now - 90_000, output: 100 }, // outside the window
      { at: now - 30_000, output: 30 },
      { at: now - 5_000, output: 30 },
    ],
  };

  const speed = speedOf(p, now);
  assert.equal(speed.avgTokPerSec, 50); // 300 output tokens in 6 s of model time
  assert.equal(speed.recentTokPerSec, 1); // 60 tokens in the last 60 s / 60
});

test("speedOf reports null when there is no model time or no recent output", () => {
  const now = 1_000_000;
  const base = {
    tokens: { input: 10, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    modelMs: 500,
    outputSamples: [{ at: now - 120_000, output: 100 }],
  };
  assert.deepEqual(speedOf(base, now), { avgTokPerSec: null, recentTokPerSec: null });
});

test("tool kinds: read, edit, write, search, web, other", () => {
  const raw = jsonl(
    tool(1000, "r1", "read", { status: "completed", input: { path: "/x/repo/.foreman/wt/tm1/docs/a.md" } }),
    tool(1001, "r2", "read", { status: "completed", input: { path: "/elsewhere/b.md" } }),
    tool(1002, "e1", "edit", {
      status: "completed",
      input: { path: "src/a.js", oldString: "a\nb", newString: "c\nd\ne" },
    }),
    tool(1003, "w1", "write", { status: "completed", input: { path: "src/b.js", content: "one\ntwo\n" } }),
    tool(1004, "g1", "grep", {
      status: "completed",
      input: { pattern: "foo", path: "/x/repo/.foreman/wt/tm1/src/a.js" },
    }),
    tool(1005, "web1", "webfetch", { status: "completed", input: { url: "https://example.com" } }),
    tool(1006, "t1", "todowrite", { status: "completed", input: { todos: [{ content: "a", status: "todo" }] } }),
    tool(1007, "m1", "multiedit", {
      status: "completed",
      input: { path: "src/c.js", edits: [{ oldString: "a", newString: "b\nc" }, { oldString: "d\ne", newString: "f" }] },
    }),
  );

  const { actions } = parseOpencode(raw, CTX);
  const byId = new Map(actions.map((a) => [a.id, a] as const));

  assert.equal(byId.get("r1")?.kind, "read");
  assert.equal(byId.get("r1")?.title, "docs/a.md", "path relative to the task worktree");
  assert.equal(byId.get("r1")?.output, undefined, "a read has no output");
  assert.equal(byId.get("r2")?.title, "/elsewhere/b.md");
  assert.equal(byId.get("e1")?.kind, "edit");
  assert.equal(byId.get("e1")?.title, "src/a.js");
  assert.equal(byId.get("e1")?.output, "+3 -2");
  assert.equal(byId.get("w1")?.kind, "write");
  assert.equal(byId.get("w1")?.output, "2 lines");
  assert.equal(byId.get("g1")?.kind, "search");
  assert.equal(byId.get("g1")?.title, "foo in src/a.js");
  assert.equal(byId.get("web1")?.kind, "web");
  assert.equal(byId.get("web1")?.title, "https://example.com");
  assert.equal(byId.get("t1")?.kind, "tool");
  assert.ok(byId.get("t1")?.title.startsWith("todowrite"));
  assert.ok((byId.get("t1")?.title ?? "").length <= 120);
  assert.equal(byId.get("m1")?.kind, "edit", "multiedit is an edit");
  assert.equal(byId.get("m1")?.output, "+3 -3");
});

test("a tool title never runs past 120 characters", () => {
  const long = "x".repeat(400);
  const raw = jsonl(tool(1000, "t1", "someverylongtool", { status: "completed", input: { note: long } }));
  const [a] = parseOpencode(raw, CTX).actions;
  assert.ok(a.title.length <= 120);
});

test("text and reasoning parts become text and thinking rows", () => {
  const raw = jsonl(
    { type: "text", timestamp: 1000, part: { id: "p1", text: "Line one\nLine two" } },
    { type: "text", timestamp: 1001, part: { id: "p2", text: "just one line" } },
    { type: "reasoning", timestamp: 1002, part: { id: "p3", text: "thinking about it" } },
    { type: "text", timestamp: 1003, part: { id: "p4", type: "reasoning", text: "more thinking" } },
  );

  const { actions } = parseOpencode(raw, CTX);
  assert.deepEqual(actions.map((a) => a.kind), ["text", "text", "thinking", "thinking"]);
  assert.equal(actions[0].title, "Line one");
  assert.equal(actions[0].output, "Line two", "the output is only what follows the first line");
  assert.equal(actions[1].title, "just one line");
  assert.equal(actions[1].output, undefined);
  assert.equal(actions[2].kind, "thinking");
  assert.equal(actions[3].kind, "thinking");
});

test("error events become error rows", () => {
  const raw = jsonl({ type: "error", timestamp: 1000, error: { message: "rate limited\ntry later" } });
  const [a] = parseOpencode(raw, CTX).actions;
  assert.equal(a.kind, "error");
  assert.equal(a.status, "error");
  assert.equal(a.title, "rate limited");
  assert.equal(a.output, "try later");
});

test("OpenCode's execute tool is code mode, not a shell command", () => {
  const raw = jsonl(
    tool(1000, "x1", "execute", {
      status: "completed",
      input: { code: 'const r = await search({ query: "foreman" });\nreturn r;' },
      output: "ignored",
    }),
  );
  const [a] = parseOpencode(raw, CTX).actions;
  assert.equal(a.kind, "tool");
  assert.equal(a.title, 'code: const r = await search({ query: "foreman" });');
  assert.equal(a.output, undefined, "the tool title is the whole row; the JS is not shown again");
});

test("malformed lines are ignored", () => {
  const raw = [
    "",
    "not json at all",
    "[1,2,3]",
    "null",
    '{"type":"text","part":{"text":"no timestamp"}}',
    JSON.stringify({ type: "text", timestamp: 1000, part: { id: "p1", text: "kept" } }),
    "{broken",
  ].join("\n");

  const parsed = parseOpencode(raw, CTX);
  assert.equal(parsed.actions.length, 1);
  assert.equal(parsed.actions[0].title, "kept");
});

test("an empty stream parses to nothing", () => {
  const parsed = parseOpencode("", CTX);
  assert.deepEqual(parsed.actions, []);
  assert.equal(parsed.costUsd, 0);
  assert.equal(parsed.modelMs, 0);
  assert.equal(parsed.lastAt, null);
  assert.deepEqual(parsed.outputSamples, []);
  assert.deepEqual(parsed.steps, []);
  assert.deepEqual(parsed.tokens, { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
});

test("the recorded fixture parses into every tool kind we found", () => {
  const parsed = parseOpencode(FIXTURE, CTX);
  const kinds = new Set(parsed.actions.map((a) => a.kind));

  assert.ok(parsed.actions.length > 5);
  for (const kind of ["command", "read", "edit", "write", "search"] as const) {
    assert.ok(kinds.has(kind), `fixture has a ${kind} action`);
  }
  assert.ok(
    parsed.actions.some((a) => a.status === "error"),
    "the fixture's failed tool call is an error row",
  );
  assert.ok(parsed.tokens.input > 0);
  assert.ok(parsed.tokens.output > 0);
  assert.ok(parsed.costUsd > 0);
  assert.ok(parsed.modelMs > 0);
  assert.notEqual(parsed.lastAt, null);

  const stepFinishes = FIXTURE.split("\n").filter((l) => l.includes('"step_finish"')).length;
  assert.equal(parsed.outputSamples.length, stepFinishes);

  for (const a of parsed.actions) {
    assert.equal(a.project, CTX.project);
    assert.equal(a.actor, "builder:tm1");
    assert.equal(a.task, "tm1");
    assert.ok(a.id.length > 0);
    assert.ok(a.title.length > 0);
  }
  const ats = parsed.actions.map((a) => a.at);
  assert.deepEqual(ats, [...ats].sort((x, y) => x - y), "oldest first");
});
