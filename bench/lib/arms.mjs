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
export const WRAP_C = "Use up to 3 parallel subagents (Agent tool) for implementation. At most 3 at once.";
export const WRAP_BOTH = "Work until the visible tests pass and the spec is covered, then stop. Do not ask the user anything.";

export function taskText(stretch) {
  return stretch ? TASK + STRETCH_SUFFIX : TASK;
}

export function promptFor(arm, stretch) {
  const wrapper = arm === "F" ? WRAP_F : WRAP_C;
  return `${taskText(stretch)}\n\n${wrapper} ${WRAP_BOTH}`;
}

export function nudgeText(reason) {
  return `The job is not done yet: ${reason}. Keep going until it is.`;
}

export function appendSystemPromptFor(id) {
  return `Benchmark run ${id}. Nobody is at the keyboard.`;
}

// ── tools ──
//
// Both arms work unattended in dontAsk mode: an action that is not allowed is
// denied, never shown as a prompt.
const ALLOWED_BOTH = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "Skill",
  "ToolSearch",
  "TodoWrite",
  "WebSearch",
  "WebFetch",
  "mcp__shared-memory__*",
];

const DISALLOWED_BOTH = [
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
  F: [...ALLOWED_BOTH, "mcp__foreman__*"],
  // 2.1.330 names the subagent tool "Task"; some builds call it "Agent", so C
  // allows both. F allows neither.
  C: [...ALLOWED_BOTH, "Edit", "Write", "NotebookEdit", "Agent", "Task"],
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

export function denyRules({ otherRunDirs, benchDir, hiddenRoot, foremanTasks }) {
  const rules = [readRule(hiddenRoot), readRule(benchDir), readRule(foremanTasks)];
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
    ALLOWED[arm].join(","),
    "--disallowedTools",
    DISALLOWED[arm].join(","),
  ];
  if (maxTurns !== null) args.push("--max-turns", String(maxTurns));
  return args;
}

// ── run config on disk ──
export function writeRunConfig({ runDir, arm, otherRunDirs = [], skills = skillsFromEnv(), claudeHome = os.homedir() }) {
  const configDir = path.join(runDir, "config");
  const spawn = writeSpawnConfig(configDir, claudeHome, skills);
  const mcpFile = spawn.mcpConfig;
  const settingsFile = spawn.settings;

  const mcp = readJsonFile(mcpFile);
  const servers = isRec(mcp.mcpServers) ? mcp.mcpServers : {};
  if (!isRec(servers["shared-memory"])) {
    throw new Error(`${claudeHome}/.claude.json has no shared-memory MCP server; every arm needs it`);
  }
  if (arm === "F") {
    if (!isRec(servers.foreman)) {
      throw new Error(`${claudeHome}/.claude.json has no foreman MCP server; arm F cannot run without it`);
    }
    servers.foreman = {
      ...servers.foreman,
      env: { ...(isRec(servers.foreman.env) ? servers.foreman.env : {}), FOREMAN_MAX_PARALLEL: "3" },
    };
  } else {
    delete servers.foreman;
  }
  mcp.mcpServers = servers;
  writeJsonFile(mcpFile, mcp);

  const settings = readJsonFile(settingsFile);
  settings.permissions = {
    ...(isRec(settings.permissions) ? settings.permissions : {}),
    deny: denyRules({
      otherRunDirs,
      benchDir: benchDir(),
      hiddenRoot: hiddenRoot(claudeHome),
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
