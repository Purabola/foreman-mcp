// Event-stream metrics, watchdog kills and test-file counts (lib/metrics.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "./helpers.mjs";
import { eventMetrics, watchdogKills, testFileChanges, outTokPerMin, isTestFile } from "../lib/metrics.mjs";

test("eventMetrics sums step_finish tokens and cost and counts tools", () => {
  const f = path.join(tmpDir(), "events.jsonl");
  const ev = (o) => JSON.stringify(o);
  fs.writeFileSync(f, [
    "not json, a line OpenCode printed",
    ev({ type: "step_start", timestamp: 1000 }),
    ev({ type: "tool_use", timestamp: 2000, part: { tool: "read", state: { status: "completed", time: { start: 1000, end: 3000 } } } }),
    ev({ type: "tool_use", timestamp: 2500, part: { tool: "bash", state: { status: "error", time: { start: 1000, end: 1500 } } } }),
    ev({ type: "tool_use", timestamp: 2600, part: { tool: "bash", state: { status: "completed" } } }),
    ev({ type: "step_finish", timestamp: 3000, part: { cost: 0.001, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 1 } } } }),
    ev({ type: "step_finish", timestamp: 4000, part: { cost: 0.002, tokens: { input: 20, output: 7, cache: { read: 200 } } } }),
    ev({ type: "error", timestamp: 5000, error: { message: "ECONNRESET" } }),
    '{"type":"step_finish","part":{"cost":1', // torn last line
  ].join("\n"));
  const m = eventMetrics(f);
  assert.equal(m.steps, 2);
  assert.equal(m.cost, 0.003);
  assert.deepEqual(m.tokens, { input: 30, output: 12, reasoning: 2, cacheRead: 300, cacheWrite: 1 });
  assert.equal(m.toolCalls, 3);
  assert.deepEqual(m.toolsByName, { read: 1, bash: 2 });
  assert.equal(m.toolErrors, 1);
  assert.deepEqual(m.toolErrorsByName, { bash: 1 });
  assert.equal(m.toolSeconds, 2.5);
  assert.equal(m.runErrors, 1);
  assert.equal(m.firstEventAt, new Date(1000).toISOString());
  assert.equal(m.lastEventAt, new Date(5000).toISOString());
  assert.equal(eventMetrics(path.join(tmpDir(), "missing.jsonl")).steps, 0);
});

test("outTokPerMin counts output and reasoning per wall minute", () => {
  assert.equal(outTokPerMin({ output: 900, reasoning: 100 }, 2), 500);
  assert.equal(outTokPerMin({ output: 900 }, 0), null);
});

test("watchdogKills reads log.jsonl kind killed for the task only", () => {
  const f = path.join(tmpDir(), "log.jsonl");
  fs.writeFileSync(f, [
    JSON.stringify({ t: "a", from: "FOREMAN", to: "tA", kind: "killed", text: "commands over 150 s: 1 (160 s): npm test" }),
    JSON.stringify({ t: "b", from: "FOREMAN", to: "tB", kind: "killed", text: "other task" }),
    JSON.stringify({ t: "c", from: "FOREMAN", to: "tA", kind: "context", text: "killed nothing" }),
    JSON.stringify({ t: "d", from: "FOREMAN", to: "tA", kind: "killed", text: "again" }),
  ].join("\n"));
  assert.deepEqual(watchdogKills(f, "tA").map((k) => k.t), ["a", "d"]);
  assert.deepEqual(watchdogKills(path.join(tmpDir(), "none"), "tA"), []);
});

test("testFileChanges counts added and changed test files", () => {
  const ns = ["M\tsrc/a.js", "A\ttest/a.test.js", "M\tsrc/b.spec.ts", "A\tTests/AppTests/FooTests.swift", "D\ttests/old.js", "R100\tsrc/x.js\tsrc/__tests__/x.js", "A\tREADME.md"].join("\n");
  const t = testFileChanges(ns);
  assert.equal(t.added, 2);
  assert.equal(t.modified, 2);
  assert.equal(t.deleted, 1);
  assert.ok(isTestFile("test_parse.py"));
  assert.ok(!isTestFile("src/contest.js"));
});
