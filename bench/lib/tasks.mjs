// The benchmark tasks, described in one place.
//
// Shuttle was the first task and keeps its folders at the bench root; Ballast
// (a charge-hold daemon, no UI) lives under bench/tasks/ballast/. Everything
// else in the harness reads this module instead of hard-coding paths, so a new
// task is one descriptor here.
//
// Paths are absolute, built from this file's own location:
//   bench/lib/tasks.mjs -> BENCH = bench/, ROOT = the repository root.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TASK as SHUTTLE_PROMPT } from "./arms.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, "..");
const ROOT = path.resolve(BENCH, "..");
const BALLAST = path.join(BENCH, "tasks", "ballast");

// The Ballast wrap prompt. The arm wrapper is added by arms.mjs; this is only
// the task text, exactly as in docs/benchmark-ballast.md.
export const BALLAST_PROMPT =
  "Build the program specified in SPEC.md in this repository. It is a TypeScript project on Node 26 with dependencies installed. SPEC.md is the full specification: follow its names, codes, numbers and protocols exactly. `npm test` runs the visible smoke test.";

export const TASK_NAMES = ["shuttle", "ballast"];

// `~` at the start of a configured path means the home folder; callers set the
// env var in shells where the path was typed by hand.
function expandHome(value) {
  const trimmed = value.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

function envDir(name, fallback) {
  const given = process.env[name];
  return given && given.trim() ? path.resolve(expandHome(given)) : fallback;
}

const DESCRIPTORS = {
  shuttle: {
    name: "shuttle",
    label: "Shuttle",
    taskDir: path.join(BENCH, "task"),
    stretchFile: path.join(BENCH, "stretch", "GAME-stretch.md"),
    specFile: "GAME.md",
    prompt: SHUTTLE_PROMPT,
    capMin: 35,
    // Read at call time, so a test can point the harness at a fixture.
    hiddenDir: () => envDir("BENCH_HIDDEN_DIR", path.join(os.homedir(), ".foreman-bench", "hidden")),
    hiddenSource: path.join(BENCH, "hidden"),
    referenceDir: path.join(BENCH, "reference"),
    mutantsDir: null,
    scheduleFile: "schedule.json",
    judgeDir: "judge",
    playtest: true,
    grade: "shuttle",
    docs: [path.join(ROOT, "docs", "benchmark.md"), path.join(ROOT, "docs", "benchmark-prompt.md")],
  },
  ballast: {
    name: "ballast",
    label: "Ballast",
    taskDir: path.join(BALLAST, "task"),
    stretchFile: null,
    specFile: "SPEC.md",
    prompt: BALLAST_PROMPT,
    capMin: 75,
    hiddenDir: () => envDir("BENCH_HIDDEN_BALLAST_DIR", path.join(os.homedir(), ".foreman-bench", "hidden-ballast")),
    hiddenSource: path.join(BALLAST, "hidden"),
    referenceDir: path.join(BALLAST, "reference"),
    mutantsDir: path.join(BALLAST, "mutants"),
    scheduleFile: "schedule-ballast.json",
    judgeDir: "judge-ballast",
    playtest: false,
    grade: "ballast",
    docs: [
      path.join(ROOT, "docs", "benchmark-ballast.md"),
      path.join(ROOT, "docs", "benchmark-ballast-prompt.md"),
    ],
  },
};

export function getTask(name = "shuttle") {
  const task = DESCRIPTORS[name];
  if (!task) throw new Error(`unknown task ${name}; use shuttle or ballast`);
  return task;
}

// Every path a run must not read: both installed hidden suites, the hidden and
// reference sources, the mutation patches and the design docs. Sorted and
// deduplicated so the lock list is stable.
export function allLockPaths() {
  const paths = [];
  for (const name of TASK_NAMES) {
    const task = DESCRIPTORS[name];
    paths.push(task.hiddenDir(), task.hiddenSource, task.referenceDir, ...task.docs);
    if (task.mutantsDir) paths.push(task.mutantsDir);
  }
  return [...new Set(paths.map((p) => path.resolve(p)))].sort();
}
