// Project working rules: standing instructions the architect sets once per
// project, so every builder in that project gets them without the architect
// repeating them in each task spec.
//
// Storage: <projectRoot>/.foreman/rules.md. `.foreman/` is foreman-only and is
// never committed: writeRules adds it to the repo's git exclude file
// (info/exclude, so no tracked .gitignore changes).
//
// Wiring (done by the lead, not in this file):
//   - src/server.js: a `rules` MCP tool for the planner with two actions,
//     get (readRules) and set (writeRules); the board can show rulesSummary.
//   - src/core.js: prepend rulesBlock(projectRoot) to a builder's first
//     message (before the task spec). Skip it when the block is "".
//   - web/server/http.ts already serves GET/POST /api/projects/:key/rules.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Largest rules file accepted, in bytes (UTF-8). */
export const MAX_RULES_BYTES = 16 * 1024;

const EXCLUDE_LINE = ".foreman/";

/** Absolute path of the rules file for a project root. */
export function rulesPath(projectRoot) {
  return path.join(path.resolve(projectRoot), ".foreman", "rules.md");
}

/** Trim trailing whitespace on every line and at the end. */
function clean(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\s+$/, "");
}

/** { text, path, updatedAt } — text "" and updatedAt null when there is no file. */
export function readRules(projectRoot) {
  const file = rulesPath(projectRoot);
  try {
    const text = clean(fs.readFileSync(file, "utf8"));
    const updatedAt = Math.round(fs.statSync(file).mtimeMs);
    return { text, path: file, updatedAt };
  } catch (error) {
    if (error && error.code === "ENOENT") return { text: "", path: file, updatedAt: null };
    throw error;
  }
}

/** Make sure `.foreman/` is in the repo's git exclude file. Best effort: a non-git root is skipped. */
export function ensureExcluded(projectRoot) {
  const root = path.resolve(projectRoot);
  let excludePath;
  try {
    const out = execFileSync("git", ["-C", root, "rev-parse", "--git-path", "info/exclude"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return false;
    excludePath = path.resolve(root, out);
  } catch {
    return false;
  }
  let current = "";
  try {
    current = fs.readFileSync(excludePath, "utf8");
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  const present = current
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === EXCLUDE_LINE || line === ".foreman" || line === "/.foreman/" || line === "/.foreman");
  if (present) return false;
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(excludePath, `${sep}${EXCLUDE_LINE}\n`);
  return true;
}

/**
 * Save the rules and return { text, path, updatedAt }. Empty text deletes the
 * file. Throws when the text is over MAX_RULES_BYTES.
 */
export function writeRules(projectRoot, text) {
  const file = rulesPath(projectRoot);
  const body = clean(text);
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > MAX_RULES_BYTES) {
    throw new Error(
      `project rules are ${bytes} bytes; the limit is ${MAX_RULES_BYTES} bytes (16 KB). Shorten them.`,
    );
  }
  if (body === "") {
    fs.rmSync(file, { force: true });
    return { text: "", path: file, updatedAt: null };
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  ensureExcluded(projectRoot);
  const tmp = path.join(dir, `.rules.md.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, `${body}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return readRules(projectRoot);
}

/** The text a builder sees before its task spec, or "" when there are no rules. */
export function rulesBlock(projectRoot) {
  const { text } = readRules(projectRoot);
  if (!text) return "";
  return [
    "## Project rules (set by the architect for every task in this project; follow them)",
    "",
    text,
    "",
    "If a rule conflicts with your task spec, ask the architect.",
  ].join("\n");
}

/** A one-paragraph excerpt for the planner's board. */
export function rulesSummary(projectRoot, max = 600) {
  const { text } = readRules(projectRoot);
  if (!text) return "No project rules set.";
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const flat = lines.map((line) => line.trim()).join(" / ");
  const limit = Math.max(1, Math.trunc(max));
  const excerpt = flat.length > limit ? `${flat.slice(0, limit - 1).trimEnd()}…` : flat;
  return `Project rules (${lines.length} line${lines.length === 1 ? "" : "s"}): ${excerpt}`;
}
