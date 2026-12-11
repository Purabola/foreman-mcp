import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_GEN_TOK_PER_SEC, parseOpencode, speedOf } from "./opencode.ts";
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

test("token, cost and generation-time totals match a hand count", () => {
  const raw = jsonl(
    { type: "step_start", timestamp: 1000, part: { id: "s1" } },
    tool(1200, "c1", "read", { status: "completed", input: { path: "a.ts" }, time: { start: 1100, end: 1200 } }),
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
  // Step one ran a tool for 100 ms of its 2 s; step two had no parts.
  assert.equal(parsed.genMs, 1900 + 500);
  assert.equal(parsed.genOutput, 12 + 21);
  assert.deepEqual(parsed.outputSamples, [
    { at: 3000, output: 12, genMs: 1900 },
    { at: 4500, output: 21, genMs: 500 },
  ]);
  assert.deepEqual(parsed.steps, [
    { at: 3000, tokens: { input: 100, output: 10, reasoning: 2, cacheRead: 5, cacheWrite: 3 }, costUsd: 0.5, genMs: 1900 },
    { at: 4500, tokens: { input: 200, output: 20, reasoning: 1, cacheRead: 7, cacheWrite: 0 }, costUsd: 0.25, genMs: 500 },
  ]);
  assert.equal(parsed.lastAt, 4500);
});

test("speedOf divides the generated tokens by the generation time of the last 60 s too", () => {
  const now = 1_000_000;
  const p: Pick<OpencodeParse, "genMs" | "genOutput" | "outputSamples"> = {
    genMs: 6000,
    genOutput: 300,
    outputSamples: [
      { at: now - 90_000, output: 100, genMs: 4000 }, // outside the window
      { at: now - 30_000, output: 30, genMs: 1_000 },
      { at: now - 5_000, output: 30, genMs: 1_000 },
    ],
  };

  const speed = speedOf(p, now);
  assert.equal(speed.avgTokPerSec, 50); // 300 generated tokens in 6 s of generation
  assert.equal(speed.recentTokPerSec, 30); // 60 tokens in 2 s, not 60 tokens in a minute
});

test("speedOf reports null when the generation time is too short to mean anything", () => {
  const now = 1_000_000;
  const base = {
    genMs: 500,
    genOutput: 100,
    outputSamples: [{ at: now - 120_000, output: 100, genMs: 500 }],
  };
  assert.deepEqual(speedOf(base, now), { avgTokPerSec: null, recentTokPerSec: null });
});

test("a long tool run does not lower the generation speed", () => {
  // The same model call with and without a 30 s shell command in it. The tokens
  // and the generation time must not change: only the tool's own window is
  // taken off.
  const step = (commandEnd: number) =>
    jsonl(
      { type: "step_start", timestamp: 1000, part: { id: "s1" } },
      { type: "text", timestamp: 1200, part: { id: "p1", text: "running the suite", time: { start: 1010, end: 1200 } } },
      tool(1300, "c1", "shell", {
        status: "completed",
        input: { command: "npm test" },
        time: { start: 1300, end: commandEnd },
      }),
      {
        type: "step_finish",
        timestamp: commandEnd,
        part: { cost: 0, tokens: { input: 10, output: 100, reasoning: 20 } },
      },
    );

  const quick = parseOpencode(step(1500), CTX);
  const slow = parseOpencode(step(30_000), CTX);
  // The text window (1010 to 1200), not the step window and not the tool.
  assert.equal(quick.genMs, 190);
  assert.equal(slow.genMs, 190);
  assert.deepEqual(speedOf(slow, 31_000), speedOf(quick, 31_000));
});

test("a step with reasoning parts counts their windows, not a long tool run", () => {
  const step = (commandEnd: number) =>
    jsonl(
      { type: "step_start", timestamp: 1000, part: { id: "s1" } },
      {
        type: "reasoning",
        timestamp: 4000,
        part: { id: "r1", text: "checking the suite", time: { start: 1200, end: 4000 } },
      },
      tool(4100, "c1", "shell", {
        status: "completed",
        input: { command: "npm test" },
        time: { start: 4100, end: commandEnd },
      }),
      {
        type: "step_finish",
        timestamp: commandEnd,
        part: { cost: 0, tokens: { input: 10, output: 100, reasoning: 40 } },
      },
    );

  const quick = parseOpencode(step(5000), CTX);
  const slow = parseOpencode(step(60_000), CTX);
  // The reasoning window is 1200-4000; the 56 s shell run is not model time.
  assert.equal(quick.genMs, 2800);
  assert.equal(slow.genMs, 2800);
  assert.deepEqual(speedOf(slow, 61_000), speedOf(quick, 61_000));
});

test("prefill before the first reasoning part is not generation time", () => {
  const raw = jsonl(
    { type: "step_start", timestamp: 1000, part: { id: "s1" } },
    {
      type: "reasoning",
      timestamp: 6000,
      part: { id: "r1", text: "late thought", time: { start: 4000, end: 6000 } },
    },
    {
      type: "step_finish",
      timestamp: 6000,
      part: { cost: 0, tokens: { input: 10, output: 20, reasoning: 30 } },
    },
  );

  // Three seconds of prompt reading (1000-4000) are outside the part window.
  assert.equal(parseOpencode(raw, CTX).genMs, 2000);
});

test("a step with a long prefill does not lower the generation speed", () => {
  // A slow request (the gap from the previous step_finish to this step_start)
  // is outside the step, so it is not model time.
  const step = (start: number) =>
    jsonl(
      { type: "step_start", timestamp: start, part: { id: `s${start}` } },
      { type: "text", timestamp: start + 2000, part: { id: `p${start}`, text: "some output", time: { start, end: start + 2000 } } },
      { type: "step_finish", timestamp: start + 2000, part: { cost: 0, tokens: { input: 10, output: 100, reasoning: 0 } } },
    );

  const fast = parseOpencode(step(1000) + step(4500), CTX);
  const slow = parseOpencode(step(1000) + step(90_000), CTX); // 84 s of prefill and queue
  assert.equal(speedOf(fast, 10_000).avgTokPerSec, 50);
  assert.equal(speedOf(slow, 200_000).avgTokPerSec, 50);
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

test("a finished reasoning part carries its duration and full text", () => {
  const raw = jsonl(
    { type: "step_start", timestamp: 1000, part: { id: "s1" } },
    {
      type: "reasoning",
      timestamp: 8000,
      part: { id: "r1", text: "First line\nSecond line", time: { start: 1000, end: 8000 } },
    },
  );

  const [a] = parseOpencode(raw, CTX).actions;
  assert.equal(a.kind, "thinking");
  assert.equal(a.title, "First line");
  assert.equal(a.output, "First line\nSecond line", "the whole thought, not only the rest");
  assert.equal(a.durationMs, 7000);
});

test("an empty reasoning part keeps its duration with no output", () => {
  const raw = jsonl({
    type: "reasoning",
    timestamp: 8000,
    part: { id: "r1", text: "", time: { start: 1000, end: 8000 } },
  });

  const [a] = parseOpencode(raw, CTX).actions;
  assert.equal(a.kind, "thinking");
  assert.equal(a.title, "Thought");
  assert.equal(a.output, undefined, "nothing to expand");
  assert.equal(a.durationMs, 7000);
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
  assert.equal(parsed.genMs, 0);
  assert.equal(parsed.genOutput, 0);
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
  assert.ok(parsed.genMs > 0);
  assert.ok(parsed.genOutput > 0);
  assert.notEqual(parsed.lastAt, null);

  const stepFinishes = FIXTURE.split("\n").filter((l) => l.includes('"step_finish"')).length;
  assert.equal(parsed.steps.length, stepFinishes);
  // Steps 1 and 3 have no text parts and a window-minus-tools of only about
  // 30 ms for 134 and 93 tokens, so they used to take the whole raw step
  // window as a fallback. That fallback is gone: they are left out of the
  // speed figures (their tokens still count in the totals), so only the
  // other five steps have a sample.
  assert.equal(parsed.steps[1].genMs, 0);
  assert.equal(parsed.steps[3].genMs, 0);
  assert.equal(parsed.outputSamples.length, 5);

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

test("a step whose text arrived in one block uses the step window, or is left out of the speed", () => {
  // The provider sent 2000 tokens as one block: a 2 ms text window would read
  // as 1,000,000 tok/s. The step's own window (10 s) gives 200 tok/s.
  const step = (finish: number, output: number) =>
    jsonl(
      { type: "step_start", timestamp: 1000, part: { id: "s1" } },
      { type: "text", timestamp: finish - 10, part: { id: "p1", text: "all at once", time: { start: finish - 12, end: finish - 10 } } },
      { type: "step_finish", timestamp: finish, part: { cost: 0, tokens: { input: 10, output, reasoning: 0 } } },
    );
  const ok = parseOpencode(step(11_000, 2000), CTX);
  assert.equal(ok.genMs, 10_000);
  assert.equal(ok.outputSamples.length, 1);
  assert.ok((speedOf(ok, 11_500).recentTokPerSec ?? 0) <= MAX_GEN_TOK_PER_SEC);

  // Even the step window is implausible (5000 tokens in 1 s): no speed sample,
  // but the tokens still count.
  const bad = parseOpencode(step(2000, 5000), CTX);
  assert.equal(bad.genMs, 0);
  assert.equal(bad.outputSamples.length, 0);
  assert.equal(bad.tokens.output, 5000);
  assert.deepEqual(speedOf(bad, 2500), { avgTokPerSec: null, recentTokPerSec: null });
});

test("a one-block step before a long shell run is left out of the speed, not the raw window", () => {
  // 140 tokens arrive in one 2 ms block, then a shell command with a short
  // input runs for 110 s. The part window is implausibly fast and the window
  // minus the tool is only 20 ms, so the step has no generation time: the
  // 110 s of tool running must never count as generation.
  const oneBlock = jsonl(
    { type: "step_start", timestamp: 1000, part: { id: "s1" } },
    { type: "text", timestamp: 1012, part: { id: "p1", text: "all at once", time: { start: 1010, end: 1012 } } },
    tool(111_020, "c1", "shell", {
      status: "completed",
      input: { command: "npm test" },
      time: { start: 1020, end: 111_020 },
    }),
    {
      type: "step_finish",
      timestamp: 111_020,
      part: { cost: 0, tokens: { input: 10, output: 140, reasoning: 0 } },
    },
  );
  // A normal streamed step: 2000 tokens over 8 s.
  const streamed = jsonl(
    { type: "step_start", timestamp: 112_000, part: { id: "s2" } },
    { type: "text", timestamp: 120_000, part: { id: "p2", text: "streamed slowly", time: { start: 112_000, end: 120_000 } } },
    {
      type: "step_finish",
      timestamp: 120_000,
      part: { cost: 0, tokens: { input: 10, output: 2000, reasoning: 0 } },
    },
  );

  const parsed = parseOpencode(oneBlock + streamed, CTX);
  assert.equal(parsed.steps[0].genMs, 0, "the one-block step is left out of the speed figures");
  assert.equal(parsed.steps[1].genMs, 8000);
  assert.equal(parsed.tokens.output, 140 + 2000, "its tokens still count in the totals");
  assert.equal(parsed.genMs, 8000);
  assert.equal(parsed.genOutput, 2000);
  assert.deepEqual(parsed.outputSamples, [{ at: 120_000, output: 2000, genMs: 8000 }]);
  assert.equal(speedOf(parsed, 121_000).avgTokPerSec, 250);
});

test("a text part ending after a short tool does not pull the tool run into the fallback", () => {
  // Same one-block step, but the text part ends after the 110 s shell run.
  // The fallback window minus short tools is 12 ms, still implausibly fast
  // for 140 tokens, so the step is left out rather than counting the run.
  const raw = jsonl(
    { type: "step_start", timestamp: 1000, part: { id: "s1" } },
    tool(111_010, "c1", "shell", {
      status: "completed",
      input: { command: "npm test" },
      time: { start: 1010, end: 111_010 },
    }),
    { type: "text", timestamp: 111_012, part: { id: "p1", text: "all at once", time: { start: 111_010, end: 111_012 } } },
    {
      type: "step_finish",
      timestamp: 111_012,
      part: { cost: 0, tokens: { input: 10, output: 140, reasoning: 0 } },
    },
  );

  const parsed = parseOpencode(raw, CTX);
  assert.equal(parsed.steps[0].genMs, 0);
  assert.equal(parsed.genMs, 0);
  assert.equal(parsed.outputSamples.length, 0);
  assert.equal(parsed.tokens.output, 140);
});
