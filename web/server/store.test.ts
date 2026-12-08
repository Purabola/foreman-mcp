// The store reads a real directory tree, so this test builds a small
// FOREMAN_HOME before core.js is imported (its paths are fixed at import) and
// points the store at it. No builder process is ever started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerEvent } from "../shared/types.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-store-test-"));
process.env.FOREMAN_HOME = home;

const eventsFixture = new URL("./parse/fixtures/events.jsonl", import.meta.url);
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const createdAt = new Date().toISOString();

const C = await import("../../src/core.js");
const { createStore } = await import("./store.ts");

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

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
  fs.copyFileSync(eventsFixture, path.join(dir, "events.jsonl"));
  return dir;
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

test("snapshot carries the project, its plan, both builders and the open question", () => {
  const snapshot = store.snapshot();
  const key = C.projectKey(root);

  assert.equal(snapshot.projects.length, 1);
  const project = snapshot.projects[0];
  assert.equal(project.key, key);
  assert.equal(project.root, root);
  assert.equal(project.name, path.basename(root));
  assert.equal(typeof project.branch, "string");
  assert.ok((project.lastActivityAt ?? 0) > 0);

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
  // today, so only the second step may land in the "today" bucket.
  const todayAt = Date.now() - 1000;
  const yesterdayAt = todayAt - 24 * 60 * 60_000;
  fs.writeFileSync(
    path.join(dir, "events.jsonl"),
    [
      { type: "step_start", timestamp: yesterdayAt - 1000, part: { id: "s1" } },
      { type: "step_finish", timestamp: yesterdayAt, part: { cost: 0.5, tokens: { input: 10, output: 100 } } },
      { type: "step_start", timestamp: todayAt - 1000, part: { id: "s2" } },
      { type: "step_finish", timestamp: todayAt, part: { cost: 0.25, tokens: { input: 5, output: 7 } } },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n",
  );

  const tempStore = createStore({ home: other, watch: false });
  try {
    const usage = tempStore.snapshot().usage.builders;
    assert.equal(usage.today.tokens.output, 7, "only the step that finished today counts");
    assert.equal(usage.today.tokens.input, 5);
    assert.equal(Math.round(usage.today.costUsd * 100), 25);
    assert.equal(usage.byProject[C.projectKey(root)].tokens.output, 107, "byProject stays all-time");
    assert.ok(usage.month.tokens.output >= usage.today.tokens.output);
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

test("a merged task diffs its merge commit, after the branch is gone", () => {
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
    const diff = store.taskDiff(id);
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
    const fallback = store.taskDiff(old);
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
