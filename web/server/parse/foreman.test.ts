import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseForemanLog } from "./foreman.ts";
import type { Action } from "../../shared/types.ts";

const FIXTURE = readFileSync(new URL("./fixtures/log.jsonl", import.meta.url), "utf8");

const projectOf = (task: string): string | null => `p-${task}`;
const keyOf = (root: string): string => `k-${root.length}`;

function line(entry: Record<string, unknown>): string {
  return JSON.stringify(entry);
}

function byKind(actions: Action[], kind: string): Action | undefined {
  return actions.find((a) => a.kind === kind);
}

test("every log kind in the fixture maps to an Action", () => {
  const actions = parseForemanLog(FIXTURE, projectOf, keyOf);

  assert.equal(actions.length, FIXTURE.trim().split("\n").length);

  const kinds = new Set(actions.map((a) => a.kind));
  for (const kind of ["spec", "question", "answer", "reply", "note", "progress", "done", "merge", "discard", "stop", "error"]) {
    assert.ok(kinds.has(kind as Action["kind"]), `fixture yields a ${kind} action`);
  }

  const question = byKind(actions, "question");
  assert.equal(question?.actor, "builder:tmxe55zuh");
  assert.equal(question?.target, "opus");
  assert.equal(question?.status, "waiting");
  assert.equal(question?.task, "tmxe55zuh");

  const answer = byKind(actions, "answer");
  assert.equal(answer?.actor, "opus");
  assert.equal(answer?.target, "builder:tmxe55zuh");

  const spec = byKind(actions, "spec");
  assert.equal(spec?.actor, "opus");
  assert.equal(spec?.target, "builder:tmxe55zuh");
  assert.equal(spec?.title, "string utils", "title is the first line");
  assert.ok((spec?.output ?? "").startsWith("Create src/strings.js"), "output is the rest");

  const merge = byKind(actions, "merge");
  assert.equal(merge?.actor, "opus");
  assert.equal(merge?.target, "builder:tmxe55zvy");
  assert.equal(merge?.title, "math utils");

  const stop = byKind(actions, "stop");
  assert.equal(stop?.kind, "stop");
  assert.equal(stop?.status, "ok");

  const done = byKind(actions, "done");
  assert.equal(done?.actor, "builder:tmxe55zvy");
  assert.equal(done?.target, "opus");
});

test("the four extra kinds follow the agreed mapping", () => {
  const actions = parseForemanLog(FIXTURE, projectOf, keyOf);

  const start = actions.find((a) => a.title === "started");
  assert.equal(start?.kind, "progress");
  assert.equal(start?.actor, "foreman");
  assert.equal(start?.target, "builder:tmxe5umosfe");
  assert.equal(start?.status, "ok");

  const stalled = actions.find((a) => a.kind === "error");
  assert.equal(stalled?.actor, "foreman");
  assert.equal(stalled?.status, "error");
  assert.equal(stalled?.title, "no new step for 1 min");

  const claim = actions.find((a) => a.title.startsWith("claimed"));
  assert.equal(claim?.kind, "note");
  assert.equal(claim?.actor, "builder:tmxe9r4n94c");
  assert.equal(claim?.target, "foreman");
  assert.equal(claim?.title, "claimed 1 file");
  assert.equal(claim?.output, "README.md");
});

test("plan entries are opus notes on the plan's project", () => {
  const actions = parseForemanLog(FIXTURE, projectOf, () => "planproj");
  const plan = actions.find((a) => a.title === "Small text toolkit");

  assert.equal(plan?.kind, "note");
  assert.equal(plan?.actor, "opus");
  assert.equal(plan?.project, "planproj", "the project field goes through keyOf");
  assert.equal(plan?.task, undefined);
  assert.ok((plan?.output ?? "").includes("[doing] s1"));

  const step = actions.find((a) => a.title === "s1 → done");
  assert.equal(step?.kind, "note");
  assert.equal(step?.actor, "opus");
  assert.equal(step?.project, "planproj");
});

test("USER answers become actor you", () => {
  const raw = [
    line({ t: "2026-12-08T10:00:00.000Z", from: "USER", to: "tm9", kind: "answer", text: "Yes, keep it.\nSecond line." }),
    line({ t: "2026-12-08T10:00:01.000Z", from: "OPUS", to: "tm9", kind: "answer", text: "No." }),
  ].join("\n");

  const actions = parseForemanLog(raw, projectOf);
  assert.equal(actions[0].actor, "you");
  assert.equal(actions[0].target, "builder:tm9");
  assert.equal(actions[0].kind, "answer");
  assert.equal(actions[0].title, "Yes, keep it.");
  assert.equal(actions[0].output, "Second line.");
  assert.equal(actions[1].actor, "opus");
});

test("an unanswered question falls back to the builder default", () => {
  const raw = line({
    t: "2026-12-08T10:00:00.000Z",
    from: "tm9",
    to: "OPUS",
    kind: "default",
    text: "No answer in 20 min, using default: keep Unicode letters",
  });

  const [a] = parseForemanLog(raw, projectOf);
  assert.equal(a.kind, "answer");
  assert.equal(a.actor, "foreman");
  assert.equal(a.target, "builder:tm9");
  assert.equal(a.status, "ok");
  assert.equal(a.title, "No answer in 20 min, using default: keep Unicode letters");
});

test("unknown kinds become text and never throw", () => {
  const raw = [
    line({ t: "2026-12-08T10:00:00.000Z", from: "tm9", to: "OPUS", kind: "brand_new_kind", text: "hello" }),
    line({ t: "2026-12-08T10:00:01.000Z", from: "tm9", to: "OPUS", kind: "", text: "no kind" }),
  ].join("\n");

  const actions = parseForemanLog(raw, projectOf);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.map((a) => a.kind), ["text", "text"]);
  assert.equal(actions[0].actor, "builder:tm9");
});

test("malformed lines are ignored", () => {
  const raw = [
    "",
    "not json",
    "[1,2]",
    "null",
    '{"kind":"spec","from":"OPUS","to":"tm9","text":"no timestamp"}',
    '{"t":"not a date","kind":"spec","from":"OPUS","to":"tm9","text":"bad timestamp"}',
    line({ t: "2026-12-08T10:00:00.000Z", from: "OPUS", to: "tm9", kind: "spec", text: "kept" }),
    "{broken",
  ].join("\n");

  const actions = parseForemanLog(raw, projectOf);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].title, "kept");
});

test("the project comes from the task on either side, or stays empty", () => {
  const raw = [
    line({ t: "2026-12-08T10:00:00.000Z", from: "OPUS", to: "tm9", kind: "spec", text: "a" }),
    line({ t: "2026-12-08T10:00:01.000Z", from: "tm9", to: "OPUS", kind: "progress", text: "b" }),
    line({ t: "2026-12-08T10:00:02.000Z", from: "OPUS", to: "tm9", kind: "merged", text: "c" }),
  ].join("\n");

  const known = parseForemanLog(raw, () => "proj12345678");
  assert.deepEqual(known.map((a) => a.project), ["proj12345678", "proj12345678", "proj12345678"]);

  const unknown = parseForemanLog(raw, () => null);
  assert.deepEqual(unknown.map((a) => a.project), ["", "", ""]);
  assert.equal(unknown[0].actor, "opus");
  assert.equal(unknown[1].actor, "builder:tm9");
});

test("ids are log:<line>:<t> and actions come back oldest first", () => {
  const raw = [
    line({ t: "2026-12-08T10:00:05.000Z", from: "OPUS", to: "tm9", kind: "note", text: "later" }),
    line({ t: "2026-12-08T10:00:01.000Z", from: "OPUS", to: "tm9", kind: "note", text: "earlier" }),
  ].join("\n");

  const actions = parseForemanLog(raw, projectOf);
  assert.deepEqual(actions.map((a) => a.title), ["earlier", "later"]);
  assert.equal(actions[0].id, "log:1:2026-12-08T10:00:01.000Z");
  assert.equal(actions[1].id, "log:0:2026-12-08T10:00:05.000Z");
});

test("an empty log parses to nothing", () => {
  assert.deepEqual(parseForemanLog("", projectOf), []);
});
