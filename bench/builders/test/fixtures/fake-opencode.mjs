#!/usr/bin/env node
// A fake OpenCode CLI for the builder-bench tests. No model calls.
// FAKE_OC_MODE is a comma list: ask (ask the architect one question and wait),
// stray (also write a file in the project checkout), hang (never finish).
import fs from "node:fs";
import path from "node:path";

const [cmd, sub] = process.argv.slice(2);
if (cmd === "service") { if (sub === "status") console.log("http://127.0.0.1:1"); process.exit(0); }
if (cmd === "api") process.exit(0);
if (cmd !== "run") process.exit(0);

const modes = new Set(String(process.env.FAKE_OC_MODE || "").split(",").filter(Boolean));
const taskDir = path.dirname(process.env.FOREMAN_EXIT);
const cwd = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (e) => process.stdout.write(`${JSON.stringify({ timestamp: Date.now(), sessionID: "ses_fake", ...e })}\n`);
const tool = (name, status) => { const start = Date.now(); emit({ type: "tool_use", part: { type: "tool", tool: name, state: { status, input: {}, output: "", time: { start, end: start + 500 } } } }); };

emit({ type: "step_start", part: { type: "step-start" } });
tool("read", "completed");
tool("bash", "error");
emit({ type: "step_finish", part: { type: "step-finish", cost: 0.01, tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 3000, write: 10 } } } });

if (modes.has("hang")) { await sleep(120_000); process.exit(0); }

if (modes.has("ask")) {
  const qd = path.join(taskDir, "questions"); const ad = path.join(taskDir, "answers");
  fs.mkdirSync(qd, { recursive: true }); fs.mkdirSync(ad, { recursive: true });
  fs.writeFileSync(path.join(qd, "qfake1.json"), JSON.stringify({ question: "Which name?", options: ["a", "b"], my_default: "a", t: new Date().toISOString() }));
  const end = Date.now() + 20_000;
  while (Date.now() < end && !fs.existsSync(path.join(ad, "qfake1.json"))) await sleep(100);
  const a = JSON.parse(fs.readFileSync(path.join(ad, "qfake1.json"), "utf8"));
  fs.writeFileSync(path.join(taskDir, "answer-seen.txt"), a.text);
}

fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
fs.writeFileSync(path.join(cwd, "src", "add.js"), "export function add(a, b) {\n  return a + b;\n}\n");
fs.mkdirSync(path.join(cwd, "test"), { recursive: true });
fs.writeFileSync(path.join(cwd, "test", "add.test.js"), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("adds", () => assert.equal(add(2, 3), 5));\n');
fs.writeFileSync(path.join(taskDir, "node-modules-seen.txt"), String(fs.existsSync(path.join(cwd, "node_modules", "fakedep", "package.json"))));
if (modes.has("stray")) fs.writeFileSync(path.join(cwd, "..", "..", "..", "STRAY.txt"), "written outside the worktree\n");
tool("write", "completed");
emit({ type: "step_finish", part: { type: "step-finish", cost: 0.02, tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 4000, write: 0 } } } });
fs.writeFileSync(path.join(taskDir, "done.json"), JSON.stringify({ summary: "Implemented add().", risks: modes.has("ask") ? "Took the default name (no architect)." : "", artifacts: [], t: new Date().toISOString() }));
