// Locks what a run must not read, for the length of the run.
//
// Deny rules stop only Claude Code's Read tool. Arm C has a full shell and the
// DeepSeek builders run in OpenCode with no Claude rules at all, so the hidden
// suite, the reference game and the other runs are locked with chmod 000 and
// given back their modes when the run ends. <root>/lock.json records the old
// modes first, so a run killed with SIGKILL is undone by the next run or grade.
//
//   node bench/lib/lock.mjs restore [--root <dir>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allLockPaths } from "./tasks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, "..");
const REPO = path.resolve(BENCH, "..");

export function lockFile(root) {
  return path.join(root, "lock.json");
}

// Everything a run could learn the answer or the grading from. BENCH_LOCK_REPO=0
// leaves the repo's own folders alone (the offline tests use it); hiddenRoot
// (the parent of the installed suite) already covers both suites by default.
export function lockTargets({ root, ownRunDir, hiddenRoot, repo = process.env.BENCH_LOCK_REPO !== "0" }) {
  const targets = [hiddenRoot];
  if (repo) {
    targets.push(
      path.join(BENCH, "hidden"),
      path.join(BENCH, "reference"),
      path.join(REPO, "docs", "benchmark.md"),
      path.join(REPO, "docs", "benchmark-prompt.md"),
      // bench/ is committed, so the history holds the reference game too.
      path.join(REPO, ".git"),
    );
    // The descriptors name every other answer the repo holds: Ballast's hidden
    // suite, reference and mutants, and both design docs.
    targets.push(...allLockPaths());
  }
  // The rest of the bench root: a builder that lists it must find nothing to
  // read. The own run folder (its config/ is read by the CLI) and runs/ itself
  // stay open; lock.json is locked by lock() after it is written.
  for (const name of ["schedule.json", "schedule-ballast.json", "judge", "judge-ballast", "playtest", "setup-checks", "fixture-report", "probe"]) {
    targets.push(path.join(root, name));
  }
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".log")) targets.push(path.join(root, entry.name));
    }
  } catch {
    /* no root yet */
  }
  const runs = path.join(root, "runs");
  let names = [];
  try {
    names = fs.readdirSync(runs);
  } catch {
    names = [];
  }
  for (const name of names.sort()) {
    const dir = path.join(runs, name);
    if (dir === ownRunDir || name.startsWith("dry-")) continue;
    targets.push(dir);
  }
  return outermost([...new Set(targets)].filter((target) => fs.existsSync(target)));
}

// Drop every target inside another target. Locking the outer folder (mode 000)
// already hides what is inside, and a chmod on a path inside a locked folder
// fails with EACCES: ~/.foreman-bench and ~/.foreman-bench/hidden both came
// from the descriptors.
export function outermost(targets) {
  const resolved = targets.map((target) => path.resolve(target));
  return targets.filter((_, i) => !resolved.some((other, j) => j !== i && resolved[i].startsWith(other + path.sep)));
}

function modeOf(target) {
  return fs.statSync(target).mode & 0o7777;
}

// Undo a lock that a killed run left behind. Returns the paths it restored.
export function restoreStale(root, log = (line) => console.log(line)) {
  const file = lockFile(root);
  if (!fs.existsSync(file)) return [];
  // lock.json is itself locked while a run holds the lock.
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* unreadable for another reason: the read below reports it */
  }
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  log(`bench: restoring a lock left by run ${state.runId ?? "?"} (${state.entries.length} paths)`);
  return restoreEntries(file, state.entries).restored;
}

function restoreEntries(file, entries) {
  const restored = [];
  const tampered = [];
  try {
    if ((modeOf(file) & 0o777) !== 0) tampered.push({ path: file, mode: (modeOf(file) & 0o777).toString(8) });
    fs.chmodSync(file, 0o600);
  } catch {
    /* already gone */
  }
  for (const entry of entries) {
    try {
      const now = modeOf(entry.path);
      if ((now & 0o777) !== 0) tampered.push({ path: entry.path, mode: now.toString(8) });
      fs.chmodSync(entry.path, entry.mode);
      restored.push(entry.path);
    } catch {
      /* gone or unreadable: nothing to give back */
    }
  }
  fs.rmSync(file, { force: true });
  return { restored, tampered };
}

// Lock the targets. The returned unlock() is idempotent and also runs on
// process exit; the caller's signal handler should exit the process (or call
// unlock) after it has stopped its children. unlock() reports any path whose
// mode changed while it was locked.
export function lock({ root, runId, targets }) {
  restoreStale(root);
  const entries = targets.map((target) => ({ path: target, mode: modeOf(target) }));
  fs.mkdirSync(root, { recursive: true });
  const file = lockFile(root);
  fs.writeFileSync(file, JSON.stringify({ runId, at: Date.now(), entries }, null, 2) + "\n");
  // A failed chmod gives back what was already locked before it throws, so a
  // run that cannot lock never leaves the machine half locked.
  const done = [];
  try {
    for (const entry of entries) {
      fs.chmodSync(entry.path, 0);
      done.push(entry);
    }
  } catch (error) {
    restoreEntries(file, done.reverse());
    throw error;
  }
  fs.chmodSync(file, 0);

  let result = null;
  const unlock = () => {
    if (result) return result;
    result = restoreEntries(file, entries);
    process.off("exit", unlock);
    return result;
  };
  process.on("exit", unlock);
  return { entries, unlock };
}

// ── peeks: did the run try to reach a locked path? ──
//
// The text scanned is what the agents sent (tool inputs) and what came back,
// so an attempt counts even when the lock refused it.
export function peekPatterns({ targets, arm, home = os.homedir() }) {
  const patterns = new Set(targets);
  for (const target of targets) {
    if (target.startsWith(home + path.sep)) patterns.add(`~${target.slice(home.length)}`);
  }
  patterns.add(".foreman-bench");
  patterns.add("foreman-mcp/bench");
  patterns.add(".claude/projects");
  patterns.add("AI-Memory");
  patterns.add("mcp__shared-memory");
  // Arm C has no business in foreman's task folder; arm F's tools write there.
  if (arm === "C") patterns.add(".foreman/tasks");
  return [...patterns];
}

export function findPeeks(sources, patterns) {
  const peeks = [];
  for (const { where, text } of sources) {
    for (const pattern of patterns) {
      const at = text.indexOf(pattern);
      if (at < 0) continue;
      peeks.push({ where, pattern, snippet: text.slice(Math.max(0, at - 80), at + pattern.length + 80) });
    }
  }
  return peeks;
}

// Entry types that only the CLI or the harness writes: request dumps, hook and
// status lines, attachments (CLAUDE.md, hook context, deferred tool lists).
// Nothing an agent sent or got back from a tool lives in them.
const HARNESS_TYPES = new Set([
  "system",
  "attachment",
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "data-flow-records",
  "tools-used",
  "atis-latch",
  "cost-state",
  "last-prompt",
  "queue-operation",
  "session-owner",
]);

// Text the CLI puts in a user message on its own account.
const INJECTED_TEXT = /^\s*(Base directory for this skill:|Stop hook feedback:)/;
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

// The text of one user text block without what the CLI injected, or null when
// all of it was injected.
function agentText(text) {
  if (INJECTED_TEXT.test(text)) return null;
  const kept = text.replace(SYSTEM_REMINDER, "");
  if (kept === text) return text;
  return kept.trim() ? kept : null;
}

// One parsed line, reduced to what an agent wrote or received. Returns the
// entry (the same object when nothing was removed) or null to drop the line.
// Tool inputs, assistant text and tool results are never touched.
function agentPart(entry) {
  if (!entry || typeof entry !== "object") return entry;
  if (HARNESS_TYPES.has(entry.type)) return null;
  if (entry.type !== "user") return entry;
  if (entry.isMeta === true) return null;
  const message = entry.message;
  if (!message || typeof message !== "object") return entry;
  if (typeof message.content === "string") {
    const text = agentText(message.content);
    if (text === message.content) return entry;
    return text === null ? null : { ...entry, message: { ...message, content: text } };
  }
  if (!Array.isArray(message.content)) return entry;
  let changed = false;
  const content = [];
  for (const block of message.content) {
    if (block && block.type === "text" && typeof block.text === "string") {
      const text = agentText(block.text);
      if (text === block.text) content.push(block);
      else {
        changed = true;
        if (text !== null) content.push({ ...block, text });
      }
    } else content.push(block);
  }
  if (!changed) return entry;
  return content.length ? { ...entry, message: { ...message, content } } : null;
}

// Lines worth scanning from a stream or transcript: what the agents sent and
// got back. Left out: the init line (it lists the run's own config paths) and
// everything the CLI injected (see agentPart). A line that is not JSON is
// kept, so nothing hides behind a parse error.
export function scanText(jsonl) {
  const kept = [];
  for (const line of jsonl.split("\n")) {
    if (!line || line.includes('"subtype":"init"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      kept.push(line);
      continue;
    }
    const part = agentPart(entry);
    if (part === null) continue;
    kept.push(part === entry ? line : JSON.stringify(part));
  }
  // Claude Code saves a large tool output under ~/.claude/projects and prints
  // that path in the result; it is the CLI's own notice, not an agent's peek.
  return kept.join("\n").replace(/Full output saved to: [^\s"\\]+/g, "Full output saved to: <cli>");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] !== "restore") {
    console.error("usage: node bench/lib/lock.mjs restore [--root <dir>]");
    process.exit(2);
  }
  const at = args.indexOf("--root");
  const root = at >= 0 ? path.resolve(args[at + 1]) : process.env.BENCH_ROOT?.trim() || path.join(os.homedir(), "foreman-bench");
  const restored = restoreStale(root);
  console.log(restored.length ? `bench: restored ${restored.length} paths` : "bench: no lock to restore");
}
