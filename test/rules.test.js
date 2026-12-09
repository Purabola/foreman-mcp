// Tests for src/rules.js: per-project working rules in <root>/.foreman/rules.md.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  MAX_RULES_BYTES,
  readRules,
  rulesBlock,
  rulesPath,
  rulesSummary,
  writeRules,
} from "../src/rules.js";

function tempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-rules-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

function excludeFile(root) {
  return path.join(root, ".git", "info", "exclude");
}

function excludeCount(root) {
  return fs
    .readFileSync(excludeFile(root), "utf8")
    .split("\n")
    .filter((line) => line.trim() === ".foreman/").length;
}

test("rulesPath is <root>/.foreman/rules.md", () => {
  assert.equal(rulesPath("/tmp/x"), path.join("/tmp/x", ".foreman", "rules.md"));
});

test("readRules on a project without rules", () => {
  const root = tempRepo();
  assert.deepEqual(readRules(root), { text: "", path: rulesPath(root), updatedAt: null });
  assert.equal(rulesBlock(root), "");
  assert.equal(rulesSummary(root), "No project rules set.");
});

test("write, read and delete", () => {
  const root = tempRepo();
  const saved = writeRules(root, "- Use pnpm, not npm.   \n- Never touch dist/.\n\n\n");
  assert.equal(saved.text, "- Use pnpm, not npm.\n- Never touch dist/.");
  assert.equal(saved.path, rulesPath(root));
  assert.equal(typeof saved.updatedAt, "number");
  assert.equal(fs.readFileSync(rulesPath(root), "utf8"), "- Use pnpm, not npm.\n- Never touch dist/.\n");
  assert.deepEqual(readRules(root), saved);
  // No temp files left behind.
  assert.deepEqual(fs.readdirSync(path.join(root, ".foreman")), ["rules.md"]);

  const cleared = writeRules(root, "   \n");
  assert.deepEqual(cleared, { text: "", path: rulesPath(root), updatedAt: null });
  assert.equal(fs.existsSync(rulesPath(root)), false);
  // Deleting again is fine.
  assert.equal(writeRules(root, "").updatedAt, null);
});

test("the git exclude gets .foreman/ once, and git ignores the file", () => {
  const root = tempRepo();
  fs.mkdirSync(path.dirname(excludeFile(root)), { recursive: true });
  fs.writeFileSync(excludeFile(root), "# existing\n*.log");
  writeRules(root, "rule one");
  writeRules(root, "rule two");
  assert.equal(excludeCount(root), 1);
  assert.match(fs.readFileSync(excludeFile(root), "utf8"), /^# existing\n\*\.log\n\.foreman\/\n$/);
  const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(status.includes(".foreman"), false);
});

test("a non-git folder still saves rules", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-rules-nogit-"));
  assert.equal(writeRules(root, "plain folder").text, "plain folder");
});

test("rulesBlock wraps the rules for a builder", () => {
  const root = tempRepo();
  writeRules(root, "- Run npm test before you finish.");
  assert.equal(
    rulesBlock(root),
    [
      "## Project rules (set by the architect for every task in this project; follow them)",
      "",
      "- Run npm test before you finish.",
      "",
      "If a rule conflicts with your task spec, ask the architect.",
    ].join("\n"),
  );
});

test("rulesSummary counts lines and cuts long text", () => {
  const root = tempRepo();
  writeRules(root, "- one\n\n- two");
  assert.equal(rulesSummary(root), "Project rules (2 lines): - one / - two");
  writeRules(root, "x".repeat(1000));
  const short = rulesSummary(root, 50);
  assert.match(short, /^Project rules \(1 line\): x+…$/);
  assert.equal(short.length, "Project rules (1 line): ".length + 50);
});

test("rules over 16 KB are refused and the old file stays", () => {
  const root = tempRepo();
  writeRules(root, "keep me");
  assert.throws(() => writeRules(root, "y".repeat(MAX_RULES_BYTES + 1)), /limit is 16384 bytes \(16 KB\)/);
  assert.equal(readRules(root).text, "keep me");
  assert.equal(writeRules(root, "z".repeat(MAX_RULES_BYTES)).text.length, MAX_RULES_BYTES);
});
