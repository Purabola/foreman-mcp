// The store reads a real directory tree, so this test builds a small
// FOREMAN_HOME before core.js is imported (its paths are fixed at import) and
// points the store at it. No builder process is ever started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BuilderLive, ServerEvent, ServicesState } from "../shared/types.ts";
import { createOpusStub } from "./opus-stub.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-test-"));
process.env.FOREMAN_HOME = home;

const eventsFixture = new URL("./parse/fixtures/events.jsonl", import.meta.url);
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const createdAt = new Date().toISOString();

const C = await import("../../src/core.js");
const { createStore, isOwnFile, localDay } = await import("./store.ts");

function addTask(id: string, meta: Record<string, unknown> = {}): string {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id,
    title: `Task ${id}`,
    mode: "build",
    files: [],
    project: root,
    depends_on: [],
    plan_step: null,
    session: `ses_${id}`,
    agent: "builder",
    created: createdAt,
    state: "done",
    cwd: root,
    branch: null,
    base: null,
    ...meta,
  });
  fs.writeFileSync(path.join(dir, "spec.md"), `Spec for ${id}\n\nDo the thing.\n`);
  fs.writeFileSync(path.join(dir, "events.jsonl"), recentEvents());
  return dir;
}

// The recorded events fixture has fixed timestamps, so the "today" bucket would
// empty out a day after it was recorded. Shift every timestamp so the newest
// step lands ten minutes ago: the day and month buckets then always hold it.
let shifted: string | null = null;
function recentEvents(): string {
  if (shifted !== null) return shifted;
  const lines = fs
    .readFileSync(fileURLToPath(eventsFixture), "utf8")
    .split("\n")
    .filter((line) => line.trim());
  const stamps = lines.map((line) => Number(JSON.parse(line).timestamp)).filter((value) => Number.isFinite(value));
  const newest = Math.max(...stamps);
  const shift = Date.now() - 10 * 60_000 - newest;
  shifted = lines
    .map((line) => {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (typeof event.timestamp === "number") event.timestamp += shift;
      return JSON.stringify(event);
    })
    .join("\n") + "\n";
  return shifted;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function addQuestion(dir: string, id: string, question: Record<string, unknown>, answer?: Record<string, unknown>): void {
  writeJson(path.join(dir, "questions", `${id}.json`), question);
  if (answer) writeJson(path.join(dir, "answers", `${id}.json`), answer);
}

const taskOne = addTask("tone", { plan_step: "s1", branch: "foreman/tone", base: "deadbeefcafe" });
addQuestion(taskOne, "qone", {
  question: "Keep Unicode in slugs?",
  options: ["keep", "transliterate"],
  my_default: "transliterate",
  t: new Date(Date.now() - 30 * 60_000).toISOString(),
});
writeJson(path.join(taskOne, "done.json"), {
  summary: "Built the slug helper",
  risks: "Locale behaviour untested",
  artifacts: ["out/render.png"],
  t: new Date(Date.now() - 10 * 60_000).toISOString(),
});

const taskTwo = addTask("ttwo", { mode: "scout", title: "Task ttwo" });
addQuestion(
  taskTwo,
  "qtwo",
  { question: "Match the reference colours?", options: [], my_default: "yes", t: new Date(Date.now() - 20 * 60_000).toISOString() },
  { text: "Yes, match them", t: new Date(Date.now() - 15 * 60_000).toISOString(), by: "OPUS" },
);

writeJson(path.join(home, "plans", `${C.projectKey(root)}.json`), {
  project: root,
  goal: "Ship the dashboard",
  steps: [
    { id: "s1", title: "Server skeleton", status: "doing" },
    { id: "s2", title: "App shell", status: "todo" },
  ],
  updated: new Date(Date.now() - 40 * 60_000).toISOString(),
});

fs.writeFileSync(
  path.join(home, "log.jsonl"),
  [
    JSON.stringify({ t: new Date(Date.now() - 50 * 60_000).toISOString(), from: "OPUS", to: "tone", kind: "spec", text: "Task tone\nDo the thing" }),
    JSON.stringify({ t: new Date(Date.now() - 25 * 60_000).toISOString(), from: "OPUS", to: "ttwo", kind: "answer", text: "Yes, match them", qid: "qtwo" }),
    JSON.stringify({ t: new Date(Date.now() - 10 * 60_000).toISOString(), from: "tone", to: "OPUS", kind: "done", text: "Built the slug helper" }),
  ].join("\n") + "\n",
);

const store = createStore({ home, watch: false });
after(() => {
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
});

// The store asks git for the branch in the background, so a refresh never waits
// on it (a blocked folder can hang git). Tests poll instead of assuming it landed.
async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("snapshot carries the project, its plan, both builders and the open question", async () => {
  const snapshot = store.snapshot();
  const key = C.projectKey(root);

  assert.equal(snapshot.projects.length, 1);
  const project = snapshot.projects[0];
  assert.equal(project.key, key);
  assert.equal(project.root, root);
  assert.equal(project.name, path.basename(root));
  assert.ok((project.lastActivityAt ?? 0) > 0);
  await waitFor(() => typeof store.snapshot().projects[0].branch === "string");

  assert.equal(snapshot.plans.length, 1);
  assert.equal(snapshot.plans[0].project, key);
  assert.equal(snapshot.plans[0].goal, "Ship the dashboard");
  assert.deepEqual(snapshot.plans[0].steps.map((step) => step.id), ["s1", "s2"]);
  assert.equal(snapshot.plans[0].steps[0].status, "doing");
  assert.ok(snapshot.plans[0].updatedAt > 0);

  assert.equal(snapshot.builders.length, 2);
  const one = snapshot.builders.find((b) => b.id === "tone");
  assert.ok(one);
  assert.equal(one.title, "Task tone");
  assert.equal(one.project, key);
  assert.equal(one.state, "done");
  assert.equal(one.mode, "build");
  assert.equal(one.planStep, "s1");
  assert.equal(one.branch, "foreman/tone");
  assert.ok(one.tokens.output > 0, "tokens come from the event fixture");
  assert.ok(one.costUsd > 0, "cost comes from the event fixture");
  assert.equal(one.stalled, false);
  assert.equal(one.recent.length, 3);
  assert.equal(one.recent[2].at, Math.max(...one.recent.map((a) => a.at)));
  assert.equal(one.summary, "Built the slug helper");
  assert.equal(one.risks, "Locale behaviour untested");
  assert.deepEqual(one.artifacts, [path.resolve(root, "out/render.png")]);
  assert.equal(one.openQuestion?.id, "qone");
  assert.ok((one.lastActivityAt ?? 0) > 0);

  const two = snapshot.builders.find((b) => b.id === "ttwo");
  assert.ok(two);
  assert.equal(two.mode, "scout");
  assert.equal(two.openQuestion, undefined);
  assert.equal(two.summary, undefined);

  assert.equal(snapshot.questions.length, 1);
  assert.equal(snapshot.questions[0].id, "qone");
  assert.equal(snapshot.questions[0].project, key);
  assert.equal(snapshot.questions[0].text, "Keep Unicode in slugs?");
  assert.deepEqual(snapshot.questions[0].options, ["keep", "transliterate"]);
  assert.equal(snapshot.questions[0].builderDefault, "transliterate");

  assert.equal(snapshot.permissions.length, 0);
  assert.equal(snapshot.opus.length, 1);
  assert.equal(snapshot.opus[0].phase, "offline");

  const usage = snapshot.usage.builders;
  assert.ok(usage.today.tokens.output > 0, "today's bucket counts the builders");
  assert.ok(usage.month.tokens.output >= usage.today.tokens.output);
  assert.ok(usage.byProject[key].tokens.output >= usage.today.tokens.output);
  assert.equal(usage.aggregateTokPerSec, 0, "nothing is running");
});

test("the action history merges the log with every builder's events", () => {
  const all = store.actions();
  assert.ok(all.length > 5);
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].at <= all[i].at, "newest last");

  const spec = all.find((action) => action.kind === "spec");
  assert.ok(spec);
  assert.equal(spec.project, C.projectKey(root));
  assert.equal(spec.task, "tone");

  const mine = store.actions({ task: "tone" });
  assert.ok(mine.length > 0);
  assert.ok(mine.every((action) => action.task === "tone"));

  const limited = store.actions({ limit: 3 });
  assert.equal(limited.length, 3);
  assert.deepEqual(limited.map((action) => action.id), all.slice(-3).map((action) => action.id));

  const before = all[Math.floor(all.length / 2)].at;
  assert.ok(store.actions({ before }).every((action) => action.at < before));
  assert.ok(store.actions({ actor: "opus" }).every((action) => action.actor === "opus"));
  assert.ok(store.actions({ project: C.projectKey(root) }).length > 0);
  assert.ok(store.actions({ kind: "spec" }).every((action) => action.kind === "spec"));
});

test("task detail has the spec, answered questions and its own actions", () => {
  const detail = store.detail("tone");
  assert.ok(detail);
  assert.equal(detail.builder.id, "tone");
  assert.match(detail.spec, /Spec for tone/);
  assert.equal(detail.questions.length, 1);
  assert.equal(detail.questions[0].answer, undefined);
  assert.ok(detail.actions.length > 0);
  assert.ok(detail.actions.every((action) => action.task === "tone"));

  const answered = store.detail("ttwo");
  assert.ok(answered);
  assert.equal(answered.questions[0].answer?.text, "Yes, match them");
  assert.equal(answered.questions[0].answer?.by, "opus");

  assert.equal(store.detail("nosuchtask"), null);
});

test("a refresh with nothing changed emits no events", () => {
  const seen: ServerEvent[] = [];
  const unsubscribe = store.subscribe((event) => seen.push(event));
  store.refresh();
  unsubscribe();
  assert.deepEqual(seen, []);
});

test("answering a question emits question_resolved", () => {
  const seen: ServerEvent[] = [];
  const unsubscribe = store.subscribe((event) => seen.push(event));
  writeJson(path.join(home, "tasks", "tone", "answers", "qone.json"), {
    text: "Transliterate",
    t: new Date().toISOString(),
    by: "USER",
  });
  store.refresh();
  unsubscribe();

  const resolved = seen.find((event) => event.type === "question_resolved");
  assert.ok(resolved);
  if (resolved && resolved.type === "question_resolved") {
    assert.equal(resolved.id, "qone");
    assert.equal(resolved.task, "tone");
  }
  assert.equal(store.snapshot().questions.length, 0);
  assert.equal(store.snapshot().builders.find((b) => b.id === "tone")?.openQuestion, undefined);
});

test("a new event line emits a builder event and an action event", () => {
  const seen: ServerEvent[] = [];
  const unsubscribe = store.subscribe((event) => seen.push(event));
  const line = {
    type: "tool_use",
    timestamp: Date.now(),
    part: {
      id: "call-test-append",
      type: "tool",
      tool: "read",
      state: { status: "completed", input: { path: "src/strings.js" } },
    },
  };
  fs.appendFileSync(path.join(home, "tasks", "tone", "events.jsonl"), JSON.stringify(line) + "\n");
  store.refresh();
  unsubscribe();

  const types = seen.map((event) => event.type);
  assert.ok(types.includes("builder"), `expected a builder event in ${types.join(",")}`);
  assert.ok(types.includes("action"), `expected an action event in ${types.join(",")}`);

  const action = seen.find((event) => event.type === "action");
  assert.ok(action);
  if (action && action.type === "action") {
    assert.equal(action.data.kind, "read");
    assert.equal(action.data.title, "src/strings.js");
  }
});

test("usage counts each step on the day it finished, not the day the task was created", () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-usage-"));
  const dir = path.join(other, "tasks", "tsplit");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id: "tsplit",
    title: "Task tsplit",
    mode: "build",
    files: [],
    project: root,
    depends_on: [],
    created: new Date().toISOString(),
    state: "done",
    cwd: root,
    branch: null,
    base: null,
  });

  // One step finished yesterday and one today; the task itself was created
  // today, so only the second step may land in the "today" bucket. The clock
  // is pinned to local noon, so the test passes in any time zone at any hour.
  const today = new Date();
  const noon = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12).getTime();
  const todayAt = noon - 1000;
  const yesterdayAt = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12).getTime();
  assert.notEqual(localDay(yesterdayAt), localDay(noon));
  fs.writeFileSync(
    path.join(dir, "events.jsonl"),
    [
      { type: "step_start", timestamp: yesterdayAt - 1000, part: { id: "s1" } },
      { type: "step_finish", timestamp: yesterdayAt, part: { cost: 0.5, tokens: { input: 10, output: 100 } } },
      { type: "step_start", timestamp: todayAt - 1000, part: { id: "s2" } },
      { type: "step_finish", timestamp: todayAt, part: { cost: 0.25, tokens: { input: 5, output: 7 } } },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n",
  );

  const tempStore = createStore({ home: other, watch: false, now: () => noon });
  try {
    const usage = tempStore.snapshot().usage.builders;
    assert.equal(usage.today.tokens.output, 7, "only the step that finished today counts");
    assert.equal(usage.today.tokens.input, 5);
    assert.equal(Math.round(usage.today.costUsd * 100), 25);
    // Today's step: 5 in, 7 out at 0.15 / 0.60 per MTok; the real cost field says 0.25.
    near(usage.today.apiCostUsd, (5 * 0.15 + 7 * 0.6) / 1e6);
    near(usage.byProject[C.projectKey(root)].apiCostUsd, (15 * 0.15 + 107 * 0.6) / 1e6);
    assert.ok((usage.month.apiCostUsd ?? 0) >= (usage.today.apiCostUsd ?? 0));
    assert.equal(usage.byProject[C.projectKey(root)].tokens.output, 107, "byProject stays all-time");
    assert.ok(usage.month.tokens.output >= usage.today.tokens.output);
  } finally {
    tempStore.close();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("speeds are generation speed: the tool time and the waits are not model time", () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-speed-"));
  const taskDir = (id: string): string => {
    const dir = path.join(other, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "meta.json"), {
      id,
      title: `Task ${id}`,
      mode: "build",
      files: [],
      project: root,
      depends_on: [],
      created: new Date().toISOString(),
      state: "running",
      cwd: root,
      branch: null,
      base: null,
    });
    return dir;
  };

  const now = Date.now();
  // One call: 2 s of generation with 200 tokens, then a 30 s shell command.
  const line = (event: unknown): string => JSON.stringify(event) + "\n";
  const fast = taskDir("tfast");
  fs.writeFileSync(
    path.join(fast, "events.jsonl"),
    line({ type: "step_start", timestamp: now - 40_000, part: { id: "s1" } }) +
      line({
        type: "text",
        timestamp: now - 38_000,
        part: { id: "p1", text: "hello", time: { start: now - 40_000, end: now - 38_000 } },
      }) +
      line({
        type: "tool_use",
        timestamp: now - 8_000,
        part: {
          id: "c1",
          tool: "shell",
          state: {
            status: "completed",
            input: { command: "npm test" },
            time: { start: now - 38_000, end: now - 8_000 },
          },
        },
      }) +
      line({
        type: "step_finish",
        timestamp: now - 8_000,
        part: { cost: 0, tokens: { input: 10, output: 150, reasoning: 50 } },
      }),
  );
  // A second running builder that generated 100 tokens in 4 s, so the last
  // minute has both.
  const slow = taskDir("tslow");
  fs.writeFileSync(
    path.join(slow, "events.jsonl"),
    line({ type: "step_start", timestamp: now - 14_000, part: { id: "s1" } }) +
      line({
        type: "text",
        timestamp: now - 10_000,
        part: { id: "p1", text: "there", time: { start: now - 14_000, end: now - 10_000 } },
      }) +
      line({
        type: "step_finish",
        timestamp: now - 10_000,
        part: { cost: 0, tokens: { input: 10, output: 100, reasoning: 0 } },
      }),
  );

  const tempStore = createStore({ home: other, watch: false });
  try {
    const snapshot = tempStore.snapshot();
    const usage = snapshot.usage.builders;
    // tfast: 200 tokens in 2 s. tslow: 100 tokens in 4 s.
    assert.equal(
      Math.round(usage.avgTokPerSec ?? 0),
      50,
      "300 tokens over 6 s of generation, not over the 40 s the steps took",
    );
    const fastBuilder = snapshot.builders.find((builder) => builder.id === "tfast");
    assert.equal(fastBuilder?.speed.recentTokPerSec, 100);
    const slowBuilder = snapshot.builders.find((builder) => builder.id === "tslow");
    assert.equal(slowBuilder?.speed.recentTokPerSec, 25);
    // Both are running, so the aggregate is the combined rate of both.
    assert.equal(usage.aggregateTokPerSec, 125);
  } finally {
    tempStore.close();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

// A throwaway repo for the diff of a merged task: one commit on a task branch
// merged with --no-ff, then unrelated work on the main line.
function diffRepo(): { repo: string; base: string; mergeCommit: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-diff-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  fs.writeFileSync(path.join(repo, "app.txt"), "one\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");

  git("checkout", "-q", "-b", "foreman/tdiff");
  fs.writeFileSync(path.join(repo, "app.txt"), "one\ntwo\n");
  git("add", "-A");
  git("commit", "-qm", "the task's work");
  git("checkout", "-q", "-");

  git("merge", "--no-ff", "-q", "-m", "Merge foreman tdiff", "foreman/tdiff");
  const mergeCommit = git("rev-parse", "HEAD");

  // Later work on the main line, after the merge: a base...HEAD diff would
  // wrongly include it.
  fs.writeFileSync(path.join(repo, "later.txt"), "not the task\n");
  git("add", "-A");
  git("commit", "-qm", "later work");
  // A real merge removes the task's branch and worktree.
  git("branch", "-D", "foreman/tdiff");
  return { repo, base, mergeCommit };
}

// A throwaway repo with a foreman-style worktree: one change committed on the
// task branch, one change only in the working tree, and one untracked file.
function worktreeRepo(): { repo: string; worktree: string; base: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-wt-"));
  const run = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  fs.writeFileSync(path.join(repo, "app.txt"), "one\n");
  fs.writeFileSync(path.join(repo, "keep.txt"), "keep\n");
  run(repo, "init", "-q");
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "base");
  const base = run(repo, "rev-parse", "HEAD");

  const worktree = path.join(repo, ".foreman", "wt", "tdirty");
  run(repo, "worktree", "add", "-q", "-b", "foreman/tdirty", worktree, base);

  // Committed on the task branch.
  fs.writeFileSync(path.join(worktree, "committed.txt"), "done\n");
  run(worktree, "add", "committed.txt");
  run(worktree, "commit", "-qm", "the task's first step");
  // Only in the worktree's working tree.
  fs.writeFileSync(path.join(worktree, "app.txt"), "one\ntwo\n");
  // Never added to git at all: text, empty, and binary.
  fs.writeFileSync(path.join(worktree, "scratch.txt"), "draft\n");
  fs.writeFileSync(path.join(worktree, "empty.txt"), "");
  fs.writeFileSync(path.join(worktree, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  return { repo, worktree, base };
}

function addDiffTask(id: string, fields: { project: string; cwd: string; branch: string; base: string; state: string }): void {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id,
    title: `Task ${id}`,
    mode: "build",
    files: [],
    depends_on: [],
    created: new Date().toISOString(),
    ...fields,
  });
}

test("a task with a live worktree diffs committed, uncommitted and untracked work, and changes no git state", async () => {
  const { repo, worktree, base } = worktreeRepo();
  const id = "tdirty";
  addDiffTask(id, { project: repo, cwd: worktree, branch: "foreman/tdirty", base, state: "running" });

  const read = (...args: string[]): string =>
    execFileSync("git", args, { cwd: worktree, encoding: "utf8" });
  const before = {
    head: read("rev-parse", "HEAD"),
    count: read("rev-list", "--count", "HEAD"),
    status: read("status", "--porcelain"),
    staged: read("diff", "--cached"),
  };

  try {
    // Two calls: the Diffs pane refreshes every 10 s while a task runs.
    const diff = await store.taskDiff(id);
    assert.ok(diff);
    const again = await store.taskDiff(id);
    assert.ok(again);

    for (const got of [diff, again]) {
      assert.deepEqual(
        got.files.map((file) => file.path).sort(),
        ["app.txt", "committed.txt", "empty.txt", "logo.png", "scratch.txt"],
        "committed, uncommitted and untracked work all show",
      );
      const byPath = new Map(got.files.map((file) => [file.path, file]));
      const committed = byPath.get("committed.txt");
      assert.equal(committed?.status, "added");
      assert.equal(committed?.additions, 1);
      const uncommitted = byPath.get("app.txt");
      assert.equal(uncommitted?.status, "modified");
      assert.equal(uncommitted?.additions, 1);
      assert.equal(uncommitted?.deletions, 0);
      const untracked = byPath.get("scratch.txt");
      assert.equal(untracked?.status, "added");
      assert.equal(untracked?.additions, 1);
      const empty = byPath.get("empty.txt");
      assert.equal(empty?.status, "added");
      assert.equal(empty?.additions, 0);
      const binary = byPath.get("logo.png");
      assert.equal(binary?.status, "added");
      assert.equal(binary?.binary, true);
      assert.equal(got.truncated, false);
    }

    // The dashboard is read-only: no commit, no staged change, no index entry
    // from the diff itself.
    assert.equal(read("rev-parse", "HEAD"), before.head, "HEAD did not move");
    assert.equal(read("rev-list", "--count", "HEAD"), before.count, "no commit was made");
    assert.equal(read("status", "--porcelain"), before.status, "the working tree is untouched");
    assert.equal(read("diff", "--cached"), before.staged, "nothing was staged");
  } finally {
    fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("the diffstat gives the same line counts as the full diff, for a live worktree and for a branch", async () => {
  const { repo, worktree, base } = worktreeRepo();
  const id = "tstat";
  addDiffTask(id, { project: repo, cwd: worktree, branch: "foreman/tdirty", base, state: "running" });
  const sum = (diff: { files: { additions: number; deletions: number }[] }) => ({
    added: diff.files.reduce((n, f) => n + f.additions, 0),
    deleted: diff.files.reduce((n, f) => n + f.deletions, 0),
  });
  try {
    const diff = await store.taskDiff(id);
    const stat = await store.taskDiffStat(id);
    assert.ok(diff && stat);
    assert.deepEqual({ added: stat.added, deleted: stat.deleted }, sum(diff), "committed, uncommitted and untracked lines");
    assert.equal(stat.task, id);
    assert.equal(stat.truncated, false);
    // No worktree left: the branch's committed work.
    fs.rmSync(worktree, { recursive: true, force: true });
    const branchDiff = await store.taskDiff(id);
    const branchStat = await store.taskDiffStat(id);
    assert.ok(branchDiff && branchStat);
    assert.deepEqual({ added: branchStat.added, deleted: branchStat.deleted }, sum(branchDiff));
    assert.equal(await store.taskDiffStat("tnosuchtask"), null);
  } finally {
    fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a scout that runs in the project itself has no diff", async () => {
  const { repo, base } = worktreeRepo();
  const id = "tscout";
  addDiffTask(id, { project: repo, cwd: repo, branch: "", base, state: "running" });
  // The architect's own checkout is dirty; it is not the task's work.
  fs.writeFileSync(path.join(repo, "app.txt"), "one\nnot the scout's change\n");

  try {
    const diff = await store.taskDiff(id);
    assert.ok(diff);
    assert.deepEqual(diff.files, []);
  } finally {
    fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a task whose worktree is gone still diffs its branch", async () => {
  const { repo, worktree, base } = worktreeRepo();
  const id = "tnowt";
  addDiffTask(id, { project: repo, cwd: worktree, branch: "foreman/tdirty", base, state: "done" });
  fs.rmSync(worktree, { recursive: true, force: true });

  try {
    const diff = await store.taskDiff(id);
    assert.ok(diff);
    assert.deepEqual(diff.files.map((file) => file.path), ["committed.txt"], "the committed work survives");
  } finally {
    fs.rmSync(path.join(home, "tasks", id), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("a merged task diffs its merge commit, after the branch is gone", async () => {
  const { repo, base, mergeCommit } = diffRepo();
  const id = "tmerged";
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id,
    title: "Merged task",
    mode: "build",
    files: [],
    project: repo,
    depends_on: [],
    created: new Date().toISOString(),
    state: "merged",
    cwd: repo,
    branch: "foreman/tdiff",
    base,
    mergeCommit,
  });

  try {
    const diff = await store.taskDiff(id);
    assert.ok(diff);
    assert.deepEqual(diff.files.map((file) => file.path), ["app.txt"], "only the task's own change");
    assert.equal(diff.files[0].additions, 1);
    assert.equal(diff.files[0].deletions, 0);
    assert.equal(diff.truncated, false);

    // A merged task without a merge commit (written before the change) keeps
    // the old branch diff.
    const old = "toldmerged";
    const oldDir = path.join(home, "tasks", old);
    fs.mkdirSync(oldDir, { recursive: true });
    writeJson(path.join(oldDir, "meta.json"), {
      id: old,
      title: "Old merged task",
      mode: "build",
      files: [],
      project: repo,
      depends_on: [],
      created: new Date().toISOString(),
      state: "merged",
      cwd: repo,
      branch: "foreman/tdiff",
      base,
    });
    const fallback = await store.taskDiff(old);
    assert.ok(fallback);
    // The branch is gone in this repo, so base...HEAD is what is left: that
    // includes the later work, which is exactly the old behaviour.
    assert.ok(fallback.files.some((file) => file.path === "later.txt"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join(home, "tasks", "toldmerged"), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("registered projects show without tasks, a live Opus process makes a project active, and context survives", () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-registered-")));
  const registeredRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-registered-a-")));
  const taskRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-registered-b-")));
  const taskKey = C.projectKey(taskRoot);

  writeJson(path.join(other, "projects.json"), [{ root: registeredRoot, addedAt: 1234 }]);
  const dir = path.join(other, "tasks", "tctx");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id: "tctx",
    title: "Task tctx",
    mode: "build",
    files: [],
    project: taskRoot,
    depends_on: [],
    session: "ses_ctx",
    created: new Date().toISOString(),
    state: "done",
    cwd: taskRoot,
    branch: null,
    base: null,
  });

  const stub = createOpusStub();
  const opus = {
    ...stub,
    states: (keys: string[]) =>
      keys.map((project) => {
        const base = stub.states([project])[0];
        return { ...base, project, processAlive: project === taskKey };
      }),
  };
  const context = {
    used: 100,
    limit: 1000,
    compactAt: null,
    compactions: 0,
    system: [],
    toolsTokens: 12,
    model: "test/model",
    measuredAt: 1,
  };
  let serviceState: ServicesState = {
    opencode: { state: "running", startedByForeman: true, idleSince: null, stopsAt: null },
    idleMinutes: 60,
  };
  const go = {
    rolling: { percent: 1, limited: false, resetsAt: 1 },
    weekly: { percent: 2, limited: false, resetsAt: 2 },
    monthly: { percent: 3, limited: false, resetsAt: 3 },
    usageURL: null,
    fetchedAt: 1,
  };
  const services = {
    state: () => serviceState,
    usage: () => go,
    context: (session: string) => (session === "ses_ctx" ? context : undefined),
    live: () => null,
    notifyBuilders: () => {},
    subscribe: () => () => {},
    start: async () => {},
    close: () => {},
  };

  const registeredStore = createStore({ home: other, opus, services, watch: false });
  try {
    const snapshot = registeredStore.snapshot();
    assert.equal(snapshot.projects.length, 2);

    const idle = snapshot.projects.find((project) => project.root === registeredRoot);
    assert.ok(idle);
    assert.equal(idle.registered, true);
    assert.equal(idle.active, false, "no builders and no Opus process");

    const live = snapshot.projects.find((project) => project.root === taskRoot);
    assert.ok(live);
    assert.equal(live.registered, false);
    assert.equal(live.active, true, "the Opus process is alive");

    const builder = snapshot.builders.find((item) => item.id === "tctx");
    assert.ok(builder);
    assert.deepEqual(builder.context, context, "the last context survives a stopped builder");
    assert.ok(snapshot.usage.opencodeGo, "Go usage is in the snapshot");
    assert.equal(snapshot.services.opencode.state, "running");

    const seen: ServerEvent[] = [];
    const unsubscribe = registeredStore.subscribe((event) => seen.push(event));
    serviceState = {
      ...serviceState,
      opencode: { ...serviceState.opencode, state: "stopped" },
    };
    registeredStore.refresh();
    unsubscribe();
    const serviceEvent = seen.find((event) => event.type === "services");
    assert.ok(serviceEvent, `expected a services event in ${seen.map((event) => event.type).join(",")}`);
    if (serviceEvent && serviceEvent.type === "services") {
      assert.equal(serviceEvent.data.opencode.state, "stopped");
    }
  } finally {
    registeredStore.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(registeredRoot, { recursive: true, force: true });
    fs.rmSync(taskRoot, { recursive: true, force: true });
  }
});

test("a running builder carries the service live status; a stopped one does not", () => {
  const liveHome = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-live-"));
  const addLiveTask = (id: string, session: string, state: string): void => {
    const dir = path.join(liveHome, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "meta.json"), {
      id,
      title: `Task ${id}`,
      mode: "build",
      files: [],
      project: root,
      depends_on: [],
      session,
      agent: "builder",
      created: createdAt,
      state,
      cwd: path.join(root, ".foreman", "wt", id),
      branch: `foreman/${id}`,
      base: null,
    });
    fs.writeFileSync(path.join(dir, "spec.md"), `Spec for ${id}\n`);
    fs.writeFileSync(path.join(dir, "events.jsonl"), recentEvents());
  };
  addLiveTask("tlive", "ses_live", "running");
  addLiveTask("tstop", "ses_stop", "done");

  const lives: Record<string, BuilderLive> = {
    ses_live: { phase: "tool", tool: "shell", title: "npm test", since: 1234 },
    ses_stop: { phase: "thinking", since: 999 },
  };
  const services = {
    state: (): ServicesState => ({
      opencode: { state: "running", startedByForeman: true, idleSince: null, stopsAt: null },
      idleMinutes: 60,
    }),
    usage: () => null,
    context: () => undefined,
    live: (session: string): BuilderLive | null => lives[session] ?? null,
    notifyBuilders: () => {},
    subscribe: () => () => {},
    start: async () => {},
    close: () => {},
  };

  const liveStore = createStore({ home: liveHome, opus: createOpusStub(), services, watch: false });
  try {
    const snapshot = liveStore.snapshot();
    const running = snapshot.builders.find((builder) => builder.id === "tlive");
    assert.ok(running);
    assert.deepEqual(running.live, lives.ses_live);
    const stopped = snapshot.builders.find((builder) => builder.id === "tstop");
    assert.ok(stopped);
    assert.equal(stopped.live, null, "only running builders ask the service for live status");
  } finally {
    liveStore.close();
    fs.rmSync(liveHome, { recursive: true, force: true });
  }
});

function near(actual: number | undefined, expected: number): void {
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-12, `expected ${expected}, got ${actual}`);
}

test("a Go-route builder reports cost 0 and an API-equivalent cost from its tokens", () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-api-"));
  const dir = path.join(other, "tasks", "tgo");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id: "tgo",
    title: "Task tgo",
    mode: "build",
    files: [],
    project: root,
    depends_on: [],
    created: new Date().toISOString(),
    state: "done",
    cwd: root,
    branch: null,
    base: null,
    route: "go",
    model: "opencode-go/deepseek-v4.1-flash#high",
    effort: "max",
  });
  const at = Date.now() - 1000;
  fs.writeFileSync(
    path.join(dir, "events.jsonl"),
    [
      { type: "step_start", timestamp: at - 1000, part: { id: "s1" } },
      {
        type: "step_finish",
        timestamp: at,
        // Reasoning is billed as output; cache reads at the cheap rate; cache writes are free.
        part: { cost: 0, tokens: { input: 4000, output: 900, reasoning: 100, cache: { read: 80_000, write: 2000 } } },
      },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  const tempStore = createStore({ home: other, watch: false });
  try {
    const snapshot = tempStore.snapshot();
    const builder = snapshot.builders.find((entry) => entry.id === "tgo");
    assert.ok(builder);
    assert.equal(builder.costUsd, 0);
    assert.equal(builder.effort, "high", "the run's #variant wins over the asked-for max (capped)");
    const expected = (4000 * 0.15 + (900 + 100) * 0.6 + 80_000 * 0.003) / 1e6;
    near(builder.apiCostUsd, expected);
    near(snapshot.usage.builders.today.apiCostUsd, expected);
    assert.equal(snapshot.usage.builders.today.costUsd, 0);
    assert.ok(expected > 0);
  } finally {
    tempStore.close();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("an empty store has a zero API-equivalent cost, not a missing one", () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-api-empty-"));
  const tempStore = createStore({ home: other, watch: false });
  try {
    const usage = tempStore.snapshot().usage.builders;
    assert.equal(usage.today.apiCostUsd, 0);
    assert.equal(usage.month.apiCostUsd, 0);
  } finally {
    tempStore.close();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("bench-run projects never reach the client, but their running builders still keep the service up", () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-bench-")));
  const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-bench-real-")));
  const benchRoot = path.join(other, "foreman-bench", "runs", "20261209-162110-F-apzx", "ws");
  const benchKey = C.projectKey(benchRoot);
  fs.mkdirSync(benchRoot, { recursive: true });

  writeJson(path.join(other, "projects.json"), [
    { root: realRoot, addedAt: 1 },
    { root: benchRoot, addedAt: 2 },
  ]);
  writeJson(path.join(other, "plans", `${benchKey}.json`), {
    project: benchRoot,
    goal: "bench goal",
    steps: [{ id: "s1", title: "step", status: "doing" }],
  });
  function task(id: string, project: string, state: string, session?: string): void {
    const dir = path.join(other, "tasks", id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "meta.json"), {
      id,
      title: `Task ${id}`,
      mode: "build",
      files: [],
      project,
      depends_on: [],
      created: new Date().toISOString(),
      state,
      cwd: project,
      branch: null,
      base: null,
      ...(session ? { session } : {}),
    });
  }
  task("treal", realRoot, "done");
  task("tbench", benchRoot, "running", "ses_bench");
  writeJson(path.join(other, "tasks", "tbench", "questions", "q1.json"), { question: "bench?", t: new Date().toISOString() });

  const notified: ServiceBuilderLike[][] = [];
  type ServiceBuilderLike = { session?: string; state: string };
  const services = {
    state: () => ({
      opencode: { state: "running" as const, startedByForeman: true, idleSince: null, stopsAt: null },
      idleMinutes: 60,
    }),
    usage: () => null,
    context: () => undefined,
    live: () => null,
    notifyBuilders: (list: ServiceBuilderLike[]) => notified.push(list),
    subscribe: () => () => {},
    start: async () => {},
    close: () => {},
  };

  // `other` stands in for the user's home, where the bench folders live.
  const benchStore = createStore({ home: other, services, watch: false, benchHome: other });
  try {
    const snapshot = benchStore.snapshot();
    assert.deepEqual(
      snapshot.projects.map((project) => project.root),
      [realRoot],
      "only the real project is listed",
    );
    assert.equal(snapshot.plans.length, 0, "the bench plan is hidden");
    assert.deepEqual(
      snapshot.builders.map((builder) => builder.id),
      ["treal"],
      "the bench builder is hidden",
    );
    assert.equal(snapshot.questions.length, 0, "the bench question is hidden");
    assert.equal(snapshot.usage.builders.byProject[benchKey], undefined);
    assert.equal(benchStore.actions().some((action) => action.project === benchKey), false);
    assert.equal(benchStore.detail("tbench"), null);

    benchStore.refresh();
    const last = notified.at(-1) ?? [];
    assert.ok(
      last.some((entry) => entry.session === "ses_bench" && entry.state === "running"),
      "a running bench builder still counts for the service idle timer",
    );
  } finally {
    benchStore.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(realRoot, { recursive: true, force: true });
  }
});

// A minimal task in another home.
function writeTask(dirHome: string, id: string, meta: Record<string, unknown>, events?: unknown[]): string {
  const dir = path.join(dirHome, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "meta.json"), {
    id,
    title: `Task ${id}`,
    mode: "build",
    files: [],
    depends_on: [],
    created: new Date().toISOString(),
    state: "done",
    branch: null,
    base: null,
    ...meta,
  });
  if (events) fs.writeFileSync(path.join(dir, "events.jsonl"), events.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return dir;
}

test("a malformed task file is skipped: a numeric project and a timestamp past year 9999 do not crash the store", () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-bad-")));
  const goodRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-bad-root-")));
  writeTask(other, "tgood", { project: goodRoot, cwd: goodRoot });
  writeTask(other, "tnumber", { project: 123, cwd: goodRoot });
  writeTask(other, "tfuture", { project: goodRoot, cwd: goodRoot }, [
    { type: "step_start", timestamp: 9e15 - 1000, part: { id: "s1" } },
    { type: "step_finish", timestamp: 9e15, part: { cost: 0.1, tokens: { input: 1, output: 2 } } },
  ]);
  writeJson(path.join(other, "plans", "numeric.json"), { project: 123, goal: "bad", steps: [] });

  let tempStore: ReturnType<typeof createStore> | null = null;
  try {
    tempStore = createStore({ home: other, watch: false });
    const snapshot = tempStore.snapshot();
    assert.deepEqual(snapshot.projects.map((project) => project.root), [goodRoot], "only real roots are projects");
    const ids = snapshot.builders.map((builder) => builder.id);
    assert.ok(ids.includes("tgood"), "the good task still shows");
    assert.equal(snapshot.builders.find((builder) => builder.id === "tnumber")?.project ?? "", "", "no project for a number");
    assert.equal(snapshot.usage.builders.today.tokens.output, 0, "a step with no real date counts in no day");
    tempStore.refresh();
    assert.ok(tempStore.snapshot().builders.some((builder) => builder.id === "tgood"));
  } finally {
    tempStore?.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(goodRoot, { recursive: true, force: true });
  }
});

test("a refresh that throws keeps the last snapshot and logs one line per minute at most", () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-fail-")));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-fail-root-")));
  writeTask(other, "tkeep", { project: root, cwd: root });
  let broken = false;
  const lines: string[] = [];
  const tempStore = createStore({
    home: other,
    watch: false,
    log: (line) => lines.push(line),
    now: () => {
      if (broken) throw new Error("disk on fire");
      return Date.now();
    },
  });
  try {
    const before = tempStore.snapshot();
    assert.equal(before.builders.length, 1);
    broken = true;
    assert.doesNotThrow(() => tempStore.refresh());
    assert.doesNotThrow(() => tempStore.refresh());
    assert.equal(tempStore.snapshot(), before, "the previous snapshot is kept");
    assert.equal(lines.length, 1, "rate-limited to one line");
    assert.match(lines[0], /refresh failed, keeping the last snapshot: disk on fire/);
    broken = false;
    tempStore.refresh();
    assert.notEqual(tempStore.snapshot(), before, "the next good refresh goes through");
  } finally {
    tempStore.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }

  // The first load too: the store starts empty instead of throwing.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-fail-first-"));
  const firstLines: string[] = [];
  let first: ReturnType<typeof createStore> | null = null;
  let calls = 0;
  try {
    first = createStore({
      home: empty,
      watch: false,
      log: (line) => firstLines.push(line),
      // The empty state reads the clock once; the first build then fails.
      now: () => {
        calls += 1;
        if (calls > 1) throw new Error("no clock");
        return Date.now();
      },
    });
    assert.deepEqual(first.snapshot().builders, []);
    assert.equal(firstLines.length, 1);
    assert.match(firstLines[0], /first load failed/);
  } finally {
    first?.close();
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("a slow snapshot build writes one line to web.log, once a minute at most", () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-slow-")));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-slow-root-")));
  writeTask(other, "tslow1", { project: root, cwd: root });
  writeTask(other, "tslow2", { project: root, cwd: root });
  const saved = process.env.FOREMAN_SLOW_BUILD_MS;
  const lines: string[] = [];
  const fast: string[] = [];
  let slow: ReturnType<typeof createStore> | null = null;
  let quick: ReturnType<typeof createStore> | null = null;
  try {
    // Every build is "slow" at a 0 ms limit.
    process.env.FOREMAN_SLOW_BUILD_MS = "0";
    slow = createStore({ home: other, watch: false, log: (line) => lines.push(line) });
    slow.refresh();
    slow.refresh();
    assert.equal(lines.length, 1, "rate-limited to one line a minute");
    assert.match(lines[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z foreman web server: slow first load: snapshot built in \d+ ms \(2 tasks, \d+\.\d KB\)$/);
    const kb = Number(/, ([\d.]+) KB/.exec(lines[0])?.[1]);
    const real = Buffer.byteLength(JSON.stringify(slow.snapshot())) / 1024;
    assert.ok(Math.abs(kb - real) < 1, `size ${kb} KB is about the snapshot's ${real.toFixed(1)} KB`);

    // A build under the limit writes nothing.
    process.env.FOREMAN_SLOW_BUILD_MS = "600000";
    quick = createStore({ home: other, watch: false, log: (line) => fast.push(line) });
    quick.refresh();
    assert.deepEqual(fast, []);
  } finally {
    if (saved === undefined) delete process.env.FOREMAN_SLOW_BUILD_MS;
    else process.env.FOREMAN_SLOW_BUILD_MS = saved;
    slow?.close();
    quick?.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the watcher ignores the server's own files: web.log, attachments/ and opus/", () => {
  assert.equal(isOwnFile("web.log"), true);
  assert.equal(isOwnFile(path.join("attachments", "abcdef123456", "index.json")), true);
  assert.equal(isOwnFile(path.join("taken", "1-a.json")), true);
  assert.equal(isOwnFile("attachments"), true);
  assert.equal(isOwnFile(path.join("opus", "abcdef123456.json")), true);
  assert.equal(isOwnFile(path.join("tasks", "t1", "meta.json")), false);
  assert.equal(isOwnFile("log.jsonl"), false);
  assert.equal(isOwnFile("opus-notes.json"), false);
  assert.equal(isOwnFile(null), false, "an unnamed change still refreshes");
});

test("a removed builder, plan or project sends a full snapshot", () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-gone-")));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-gone-root-")));
  writeTask(other, "tstay", { project: root, cwd: root });
  const goneDir = writeTask(other, "tgone", { project: root, cwd: root });
  const tempStore = createStore({ home: other, watch: false });
  const events: ServerEvent[] = [];
  const unsubscribe = tempStore.subscribe((event) => events.push(event));
  try {
    tempStore.refresh();
    assert.equal(events.filter((event) => event.type === "snapshot").length, 0, "nothing removed, no snapshot");

    fs.rmSync(goneDir, { recursive: true, force: true });
    tempStore.refresh();
    const snaps = events.filter((event) => event.type === "snapshot");
    assert.equal(snaps.length, 1);
    const snap = snaps[0];
    assert.ok(snap.type === "snapshot");
    assert.deepEqual(snap.data.builders.map((builder) => builder.id), ["tstay"]);
  } finally {
    unsubscribe();
    tempStore.close();
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("today and month are local days, not UTC days", () => {
  const savedTz = process.env.TZ;
  // UTC+14 all year: local 13:00 is 23:00 UTC the day before.
  process.env.TZ = "Pacific/Kiritimati";
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-tz-")));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-tz-root-")));
  try {
    const now = new Date(2026, 5, 15, 23, 0).getTime(); // local 23:00
    const stepAt = new Date(2026, 5, 15, 13, 0).getTime(); // local 13:00, same local day
    assert.notEqual(new Date(now).toISOString().slice(0, 10), new Date(stepAt).toISOString().slice(0, 10), "different UTC days");
    assert.equal(localDay(now), localDay(stepAt));
    assert.equal(localDay(now), "2026-06-15");
    writeTask(other, "tlocal", { project: root, cwd: root }, [
      { type: "step_start", timestamp: stepAt - 1000, part: { id: "s1" } },
      { type: "step_finish", timestamp: stepAt, part: { cost: 0.1, tokens: { input: 3, output: 4 } } },
    ]);
    const tempStore = createStore({ home: other, watch: false, now: () => now });
    try {
      const usage = tempStore.snapshot().usage.builders;
      assert.equal(usage.today.tokens.output, 4, "the step is today in local time");
      assert.equal(usage.month.tokens.output, 4);
    } finally {
      tempStore.close();
    }
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A worktree task in its own home, for the diff limits below.
function diffTask(files: (worktree: string) => void): { home: string; repo: string; worktree: string; id: string } {
  const own = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-difflim-")));
  const { repo, worktree, base } = worktreeRepo();
  files(worktree);
  const id = "tlimits";
  writeTask(own, id, { project: repo, cwd: worktree, branch: "foreman/tdirty", base, state: "running" });
  return { home: own, repo, worktree, id };
}

test("the task diff keeps every byte: a last context line of one space, and an untracked name that starts with a space", async () => {
  // A base where blank.txt ends in an empty line: changing the line above it
  // makes the hunk end with a context line that is a single space.
  const own = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-bytes-")));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-bytes-repo-")));
  const run = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], { cwd, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(repo, "blank.txt"), "x\n\n");
  run(repo, "init", "-q");
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "base");
  const base = run(repo, "rev-parse", "HEAD");
  const worktree = path.join(repo, ".foreman", "wt", "tbytes");
  run(repo, "worktree", "add", "-q", "-b", "foreman/tbytes", worktree, base);
  fs.writeFileSync(path.join(worktree, "blank.txt"), "y\n\n");
  fs.writeFileSync(path.join(worktree, " lead.txt"), "x\n");
  writeTask(own, "tbytes", { project: repo, cwd: worktree, branch: "foreman/tbytes", base, state: "running" });
  const setup = { home: own, repo, id: "tbytes" };
  const tempStore = createStore({ home: setup.home, watch: false });
  try {
    const diff = await tempStore.taskDiff(setup.id);
    assert.ok(diff);
    const byPath = new Map(diff.files.map((file) => [file.path, file]));
    const lead = byPath.get(" lead.txt");
    assert.ok(lead, "the leading space is part of the name");
    assert.equal(lead.additions, 1);
    assert.equal(diff.truncated, false);
    const blank = byPath.get("blank.txt");
    assert.ok(blank);
    const kinds = blank.hunks.flatMap((hunk) => hunk.lines.map((line) => line.kind));
    assert.deepEqual(kinds, ["del", "add", "ctx"], "the trailing context line survives");
  } finally {
    tempStore.close();
    fs.rmSync(setup.home, { recursive: true, force: true });
    fs.rmSync(setup.repo, { recursive: true, force: true });
  }
});

test("the untracked side of a task diff is capped: 200 files, none over 1 MB, binaries without git", async () => {
  const setup = diffTask((worktree) => {
    fs.mkdirSync(path.join(worktree, "many"));
    for (let i = 0; i < 205; i++) fs.writeFileSync(path.join(worktree, "many", `f${String(i).padStart(3, "0")}.txt`), `${i}\n`);
  });
  const big = diffTask((worktree) => {
    fs.writeFileSync(path.join(worktree, "big.txt"), "y\n".repeat(600 * 1024));
  });
  const many = createStore({ home: setup.home, watch: false });
  const large = createStore({ home: big.home, watch: false });
  try {
    // Overlapping requests share one run.
    const first = many.taskDiff(setup.id);
    const second = many.taskDiff(setup.id);
    assert.equal(first, second, "one in-flight diff per task");
    const diff = await first;
    assert.ok(diff);
    const untracked = diff.files.filter((file) => file.path.startsWith("many/"));
    const others = diff.files.filter((file) => !file.path.startsWith("many/"));
    assert.equal(untracked.length + others.filter((file) => ["empty.txt", "logo.png", "scratch.txt"].includes(file.path)).length, 200);
    assert.equal(diff.truncated, true, "more than 200 untracked files is a cut diff");
    const third = many.taskDiff(setup.id);
    assert.notEqual(third, first, "a finished diff is not reused");
    await third;

    const withBig = await large.taskDiff(big.id);
    assert.ok(withBig);
    const paths = withBig.files.map((file) => file.path);
    assert.equal(paths.includes("big.txt"), false, "a file over 1 MB is left out");
    assert.equal(withBig.truncated, true);
    assert.equal(withBig.files.find((file) => file.path === "logo.png")?.binary, true, "a binary is still listed");
  } finally {
    many.close();
    large.close();
    for (const dir of [setup.home, setup.repo, big.home, big.repo]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
