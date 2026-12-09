// Definition-of-done checklists by task kind. A builder sees only its first
// message, so the checklist for the task's kind goes into that message: the
// builder checks every item before it calls done, and says in its done summary
// which items it could not meet.
//
// Lookup order for a kind (first non-empty file wins):
//   1. <projectRoot>/.foreman/checklists/<kind>.md   source "project"
//   2. $FOREMAN_HOME/checklists/<kind>.md            source "user" (FOREMAN_HOME
//      defaults to ~/.foreman)
//   3. <this repo>/checklists/<kind>.md              source "default"
// Files are read fresh on every call (no cache), so an edit applies to the next
// task. A file over MAX_CHECKLIST_BYTES is cut at that size. An empty file is
// skipped and the next level is tried.
//
// Wiring (done by the lead, not in this file):
//   - src/core.js: add checklistBlock(projectRoot, kind) to a builder's first
//     message (with the task spec). Skip it when the block is "".
//   - src/server.js / dashboard: checklistPaths shows where to put overrides.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Task kinds that have a checklist. Anything else is treated as "other". */
export const KINDS = ["ui", "render", "logic", "wiring", "other"];

/** Largest checklist text used, in bytes (UTF-8). Longer files are cut. */
export const MAX_CHECKLIST_BYTES = 16 * 1024;

const DEFAULT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "checklists");

/** A known kind, or "other". */
function normalizeKind(kind) {
  const k = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  return KINDS.includes(k) ? k : "other";
}

/** FOREMAN_HOME at call time (tests and long-running processes can change it). */
function foremanHome() {
  return process.env.FOREMAN_HOME || path.join(os.homedir(), ".foreman");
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

/** Read at most MAX_CHECKLIST_BYTES of a file; null when it does not exist. */
function readCapped(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  }
  try {
    const buf = Buffer.alloc(MAX_CHECKLIST_BYTES);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, total);
      if (n === 0) break;
      total += n;
    }
    // Drop a UTF-8 character that the cut split in half.
    return buf.subarray(0, total).toString("utf8").replace(/�+$/, "");
  } finally {
    fs.closeSync(fd);
  }
}

/** The three candidate files for a kind, in lookup order: project, user, default. */
export function checklistPaths(projectRoot, kind) {
  const k = normalizeKind(kind);
  const paths = [];
  if (projectRoot) paths.push(path.join(path.resolve(projectRoot), ".foreman", "checklists", `${k}.md`));
  else paths.push(null);
  paths.push(path.join(foremanHome(), "checklists", `${k}.md`));
  paths.push(path.join(DEFAULT_DIR, `${k}.md`));
  return paths;
}

const SOURCES = ["project", "user", "default"];

/** { kind, text, source } — text "" and source null when no file has text. */
export function checklistFor(projectRoot, kind) {
  const k = normalizeKind(kind);
  const paths = checklistPaths(projectRoot, k);
  for (let i = 0; i < paths.length; i += 1) {
    if (!paths[i]) continue;
    const raw = readCapped(paths[i]);
    if (raw === null) continue;
    const text = clean(raw);
    if (text) return { kind: k, text, source: SOURCES[i] };
  }
  return { kind: k, text: "", source: null };
}

/** The text a builder sees with its task spec, or "" when there is no checklist. */
export function checklistBlock(projectRoot, kind) {
  const { kind: k, text } = checklistFor(projectRoot, kind);
  if (!text) return "";
  return (
    `## Definition of done (${k})\n\n` +
    "Before you call done, check every item. Say in your done summary which items you could not meet and why.\n\n" +
    `${text}\n`
  );
}
