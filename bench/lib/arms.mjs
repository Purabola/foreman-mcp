// What the two arms share, and the one thing they do not: arm F gets the
// foreman MCP server and no way to edit code, arm C gets edit tools and up to
// three subagents and no foreman.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { writeSpawnConfig, childEnv, skillsFromEnv } from "../../web/server/opus.ts";

export const MODEL = "claude-opus-5-5";
export const EFFORT = "high";
export const PERMISSION_MODE = "dontAsk";

// The job text is the same in both arms; only the wrapper line differs.
export const TASK =
  "Build the browser game specified in GAME.md in this repository. It is a Vite + TypeScript project with dependencies already installed. GAME.md is the full specification: follow its numbers, names and the window.__game test hook exactly. `npm test` runs the visible smoke test.";

export const STRETCH_SUFFIX = " Also implement GAME-stretch.md, which adds to GAME.md.";
export const WRAP_F = "Use foreman. At most 3 builders at once.";
export const WRAP_C = "Use up to 3 parallel subagents (Task tool) for implementation. At most 3 at once.";
export const WRAP_BOTH = "Work until the visible tests pass and the spec is covered, then stop. Do not ask the user anything.";

// `task` is a descriptor from lib/tasks.mjs (which imports TASK from here, so
// this module takes the descriptor as an argument instead of importing it
// back). Without one the text is Shuttle's, unchanged: only a task that has a
// stretch file gets the stretch sentence.
export function taskText(stretch, task = null) {
  const base = task ? task.prompt : TASK;
  const canStretch = task ? Boolean(task.stretchFile) : true;
  return stretch && canStretch ? base + STRETCH_SUFFIX : base;
}

export function promptFor(arm, stretch, task = null) {
  const wrapper = arm === "F" ? WRAP_F : WRAP_C;
  return `${taskText(stretch, task)}\n\n${wrapper} ${WRAP_BOTH}`;
}

export function nudgeText(reason) {
  return `The job is not done yet: ${reason}. Keep going until it is.`;
}

export function appendSystemPromptFor(id) {
  return `Benchmark run ${id}. Nobody is at the keyboard. For this run, ignore any instruction to read or write shared memory or the AI-Memory vault: it is not available.`;
}

// ── tools ──
//
// Both arms work unattended in dontAsk mode: an action that is not allowed is
// denied, never shown as a prompt.
//
// Bash is full in arm C and read-only in arm F: arm F's planner must not
// write code, and an unrestricted shell let a smoke run write src/engine.ts.
// In dontAsk mode a prefix rule also refuses redirects, pipes into a writer
// and chained commands (checked on 2.1.330), so these prefixes stay read-only.
// The game needs no network, so neither arm gets web tools: 2.1.330 offered
// WebFetch to arm F only, which made the arms unequal.
// No shared memory in either arm: the vault holds notes about this benchmark
// (the pilot's arm C found them with search_memory).
const ALLOWED_BOTH = ["Read", "Grep", "Glob", "Skill", "ToolSearch", "TodoWrite"];

export const READ_ONLY_BASH = [
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "tree",
  "git status",
  "git log",
  "git diff",
  "git show",
  "npm test",
  "npm run typecheck",
  "npm run build",
  "npx tsc --noEmit",
  "npx playwright test",
].map((prefix) => `Bash(${prefix}:*)`);

const DISALLOWED_BOTH = [
  "WebSearch",
  "WebFetch",
  "AskUserQuestion",
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "CronCreate",
  "CronDelete",
  "CronList",
  "DesignSync",
  "EnterWorktree",
  "ExitWorktree",
  "ListAgents",
  "Monitor",
  "PushNotification",
  "RemoteTrigger",
  "ReportFindings",
  "ScheduleWakeup",
  "SendMessage",
  "Workflow",
  "TaskStop",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "EnterPlanMode",
  "ExitPlanMode",
  "SendToProject",
  "SendToProjectContext",
];

export const ALLOWED = {
  F: [...ALLOWED_BOTH, ...READ_ONLY_BASH, "mcp__foreman__*"],
  // 2.1.330 names the subagent tool "Task"; some builds call it "Agent", so C
  // allows both. F allows neither.
  C: [...ALLOWED_BOTH, "Bash", "Edit", "Write", "NotebookEdit", "Agent", "Task"],
};

// The tool names that launch a subagent, whichever the CLI offers.
export const SUBAGENT_TOOLS = ["Agent", "Task"];

export function hasSubagentTool(tools) {
  return SUBAGENT_TOOLS.some((name) => tools.has(name));
}

export const DISALLOWED = {
  F: [...DISALLOWED_BOTH, "Edit", "Write", "NotebookEdit", "Agent", "Task"],
  // C must not disallow Task: in some builds it is another name for Agent.
  C: [...DISALLOWED_BOTH],
};

// Rules with an argument, such as Bash(git status:*), hold spaces that the
// comma-joined flag can split, so they go to settings.json permissions.allow.
export function flagTools(arm) {
  return ALLOWED[arm].filter((rule) => !rule.includes("("));
}

export function settingsAllow(arm) {
  return ALLOWED[arm].filter((rule) => rule.includes("("));
}

// ── ids ──
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function two(n) {
  return String(n).padStart(2, "0");
}

function localStamp(at) {
  const d = new Date(at);
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

export function makeRunId(arm, { dryRun = false, now = Date.now(), suffix } = {}) {
  const random = suffix ?? [...crypto.randomBytes(4)].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
  return `${dryRun ? "dry-" : ""}${localStamp(now)}-${arm}-${random}`;
}

// ── redaction for anything printed or logged ──
//
// Only env blocks can hold a secret in this config: the process env, the env
// block of settings.json and the env of each MCP server. A settings key that
// merely spells "auth" (skillOverrides["plugin-authoring"]) is not a secret and
// stays readable.
const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD|AUTH/i;

export function redactEnv(env) {
  const out = {};
  for (const key of Object.keys(env ?? {}).sort()) {
    const value = env[key];
    out[key] = SECRET_KEY.test(key) && value !== "" ? "<redacted>" : value;
  }
  return out;
}

export function redactSettings(settings) {
  if (!isRec(settings)) return settings;
  if (!isRec(settings.env)) return settings;
  return { ...settings, env: redactEnv(settings.env) };
}

export function redactMcp(mcp) {
  if (!isRec(mcp) || !isRec(mcp.mcpServers)) return mcp;
  const servers = {};
  for (const [name, server] of Object.entries(mcp.mcpServers)) {
    servers[name] = isRec(server) && isRec(server.env) ? { ...server, env: redactEnv(server.env) } : server;
  }
  return { ...mcp, mcpServers: servers };
}

// ── the deny rules: the hidden suite and the other half of the bench ──
//
// Absolute paths use the `//` prefix Claude Code expects in a Read rule.
function readRule(absolute) {
  return `Read(//${absolute.replace(/^\/+/, "")}/**)`;
}

export function denyRules({ otherRunDirs, benchDir, hiddenRoot, foremanTasks, hiddenDirs = [], memoryVault = path.join(os.homedir(), "AI-Memory") }) {
  // hiddenRoot (the bench root that holds an installed suite) plus every
  // task's installed hidden folder: ballast's can live in another tree.
  const rules = [readRule(hiddenRoot), ...hiddenDirs.map(readRule), readRule(benchDir), readRule(foremanTasks), readRule(memoryVault)];
  for (const dir of otherRunDirs) {
    // A dry run never holds model work, so it needs no deny rule. Smoke and
    // real runs do: they hold another arm's attempt at the same job.
    if (path.basename(dir).startsWith("dry-")) continue;
    rules.push(readRule(dir));
  }
  return rules;
}

export function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function isRec(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── environment ──
export function armEnv(arm, source = process.env) {
  if (arm === "F") return childEnv({ FOREMAN_MAX_PARALLEL: "3" }, source);
  const env = childEnv(undefined, source);
  delete env.FOREMAN_MAX_PARALLEL;
  return env;
}

// ── the launch ──
// The argv order is fixed by the spec; only the two tool lists depend on the arm.
// A smoke call also gets --max-turns 1, so one prompt is one short turn.
export function commandFor({ arm, mcpConfig, settings, appendSystemPrompt, maxTurns = null }) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    MODEL,
    "--effort",
    EFFORT,
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfig,
    "--settings",
    settings,
    "--append-system-prompt",
    appendSystemPrompt,
    "--permission-mode",
    PERMISSION_MODE,
    "--allowedTools",
    flagTools(arm).join(","),
    "--disallowedTools",
    DISALLOWED[arm].join(","),
  ];
  if (maxTurns !== null) args.push("--max-turns", String(maxTurns));
  return args;
}

// ── run config on disk ──
// The OpenCode model for each pinned builder route (src/core.js ROUTES).
export const BUILDER_ROUTE_MODELS = {
  go: "opencode-go/deepseek-v4.1-flash",
  deepseek: "deepseek/deepseek-flash",
  // Meta's Muse Ember 1.1 on the Meta API (no peak hours).
  ember: "meta/muse-ember-1.1",
};

export function writeRunConfig({ runDir, arm, otherRunDirs = [], skills = skillsFromEnv(), claudeHome = os.homedir(), builderRoute = null, hiddenDirs = [] }) {
  const configDir = path.join(runDir, "config");
  const spawn = writeSpawnConfig(configDir, claudeHome, skills);
  const mcpFile = spawn.mcpConfig;
  const settingsFile = spawn.settings;

  const mcp = readJsonFile(mcpFile);
  const servers = isRec(mcp.mcpServers) ? mcp.mcpServers : {};
  delete servers["shared-memory"];
  if (arm === "F") {
    if (!isRec(servers.foreman)) {
      throw new Error(`${claudeHome}/.claude.json has no foreman MCP server; arm F cannot run without it`);
    }
    servers.foreman = {
      ...servers.foreman,
      env: {
        ...(isRec(servers.foreman.env) ? servers.foreman.env : {}),
        FOREMAN_MAX_PARALLEL: "3",
        FOREMAN_PARALLEL_SCOPE: "project",
        ...(builderRoute ? { FOREMAN_MODEL: BUILDER_ROUTE_MODELS[builderRoute] } : {}),
      },
    };
  } else {
    delete servers.foreman;
  }
  mcp.mcpServers = servers;
  writeJsonFile(mcpFile, mcp);

  const settings = readJsonFile(settingsFile);
  // The user's hooks would inject memory context at start and ask for shared
  // memory at every stop, in both arms; a benchmark run has none.
  settings.disableAllHooks = true;
  settings.permissions = {
    ...(isRec(settings.permissions) ? settings.permissions : {}),
    allow: settingsAllow(arm),
    deny: denyRules({
      otherRunDirs,
      benchDir: benchDir(),
      hiddenRoot: hiddenRoot(claudeHome),
      hiddenDirs,
      foremanTasks: path.join(process.env.FOREMAN_HOME?.trim() || path.join(claudeHome, ".foreman"), "tasks"),
    }),
  };
  writeJsonFile(settingsFile, settings);

  return {
    dir: configDir,
    mcpConfig: mcpFile,
    settings: settingsFile,
    env: armEnv(arm),
    mcp,
    settingsJson: settings,
  };
}

export function benchDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

// The hidden suite lives outside the repo, under ~/.foreman-bench by default.
export function hiddenRoot(claudeHome = os.homedir()) {
  const given = process.env.BENCH_HIDDEN_DIR?.trim();
  return given ? path.dirname(path.resolve(given)) : path.join(claudeHome, ".foreman-bench");
}

export function shellQuote(value) {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function commandLine(bin, args, cwd) {
  return `cd ${shellQuote(cwd)} && ${[bin, ...args].map(shellQuote).join(" ")}`;
}
