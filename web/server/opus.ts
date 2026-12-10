// The Opus session manager: runs one headless Claude Code process per project
// and turns its stream-json output into the dashboard's states, actions,
// permissions and usage.
//
// Everything the dashboard shows is rebuilt from files the manager writes:
//   ~/.foreman/opus/<projectKey>.json               current session + the list
//   ~/.foreman/opus/<projectKey>.<sessionId>.jsonl  that session's stream lines
// so a restart of the web server keeps history, tokens and the session list.
// The browser never reads these files; only the server does.
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as C from "../../src/core.js";
import type {
  Action,
  Attachment,
  BuilderLive,
  OpusContext,
  OpusEffort,
  OpusPermissionMode,
  OpusPhase,
  OpusSessionInfo,
  OpusState,
  PermissionRequest,
  ProjectKey,
  RateWindow,
  ServerEvent,
  Tokens,
  Usage,
  UsageBucket,
} from "../shared/types.ts";
import { OPUS_EFFORTS, OPUS_MODELS, OPUS_PERMISSION_MODES } from "../shared/types.ts";
import { notify as defaultNotify } from "./notify.ts";
import { phaseAfterTurn, phaseFor, parseClaude, speedOf as claudeSpeedOf, streamEventInfo } from "./parse/claude.ts";
import type { ClaudeParse, RateWindows } from "./parse/claude.ts";
import { zeroOpusUsage, zeroTokens, zeroUsageBucket } from "./opus-stub.ts";
import type { OpusProvider, OpusSettings } from "./opus-stub.ts";

const DEFAULT_MODEL = "claude-opus-5-5";
const DEFAULT_EFFORT: OpusEffort = "high";
const DEFAULT_PERMISSION_MODE: OpusPermissionMode = "auto";
const DEFAULT_IDLE_MIN = 60;
const INIT_TIMEOUT_MS = 20_000;
const STDERR_TAIL = 4000;
// A streamed tool input can last minutes; the live byte count is updated at
// most this often, not once per input_json_delta.
const LIVE_BYTES_MS = 1_000;

// The skills Opus keeps. Everything else found in ~/.claude/skills is turned
// off in the generated settings file. FOREMAN_OPUS_SKILLS overrides the list.
const DEFAULT_SKILLS = ["foreman", "antialgorithm", "antislop-design", "ste80-humanizer"];
// Claude Code 2.1.330 ships a few skills inside builtin plugins; they are not
// covered by disableBundledSkills and have to be named one by one.
const BUNDLED_SKILLS = ["design", "doctor", "plugin-authoring"];
// The MCP servers Opus keeps; the rest of ~/.claude.json stays out.
const KEEP_MCP_SERVERS = ["foreman", "shared-memory"];

// Context window per model, in tokens. The result line's `modelUsage` reports
// the real window, so this table is only the fallback for a session that has
// not answered yet.
const MODEL_CONTEXT: Record<string, number> = {
  "claude-opus-5-5": 200_000,
  "claude-fable-5-2": 200_000,
  "claude-sonnet-5-5": 200_000,
};
const DEFAULT_CONTEXT = 200_000;

const SYSTEM_PROMPT =
  "You are the foreman orchestrator. Follow the foreman skill at ~/.claude/skills/foreman/SKILL.md for this whole session. " +
  "The user talks to you through the foreman web dashboard; they cannot answer AskUserQuestion, so ask questions in plain text and end your turn.";

// Tools Opus never needs. They cost tokens in the tool schema on every call.
const DISALLOWED_TOOLS = [
  "Edit",
  "Write",
  "NotebookEdit",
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
  "Task",
  "TaskStop",
  // The names 2.1.330 actually uses for the task list and plan mode, plus the
  // Claude Projects pair a signed-in session gets.
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "EnterPlanMode",
  "ExitPlanMode",
  "SendToProject",
  "SendToProjectContext",
].join(",");

// The only environment the child gets. In particular no CLAUDE_CODE_PLUGIN_DIRS
// and no CLAUDE_CODE_* from a desktop app parent: those leak plugins and
// machine-specific settings into the session.
const ENV_KEYS = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM"];

// Opus must reach Anthropic on the user's Claude subscription, whatever the
// env block of ~/.claude/settings.json says. That file may route Claude Code to
// a local model (base URL, API key, model name); these values override it in
// the generated --settings file and in the child env. An empty value clears a
// setting: with no base URL, key or token, claude uses its own login, and with
// no context limit it uses the model's real window.
const ANTHROPIC_ENV: Record<string, string> = {
  ANTHROPIC_BASE_URL: "https://api.anthropic.com",
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_AUTH_TOKEN: "",
  ANTHROPIC_MODEL: "",
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: "",
};

// Commands the dashboard may run without asking, one rule each. Read-only only:
// `find` stays out because `find -exec` and `-delete` change files.
const BASH_RULES = [
  "git status",
  "git log",
  "git diff",
  "git show",
  "git branch",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "node --test",
  "npm test",
  "npx tsc",
  "npx vitest",
];
const ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "Skill",
  "ToolSearch",
  "TodoWrite",
  "mcp__foreman__*",
  "mcp__shared-memory__*",
  ...BASH_RULES.map((rule) => `Bash(${rule}:*)`),
];

// Uploaded files live outside the project, so the child gets them through
// --add-dir and this one pre-allowed Read rule.
function allowedTools(attachmentsDir: string): string {
  const read = `Read(/${attachmentsDir.replace(/^\/+/, "")}/**)`;
  return [...ALLOWED_TOOLS, read].join(",");
}

export interface OpusManagerOptions {
  home?: string;                          // foreman home; default C.HOME
  projectRoot: (project: ProjectKey) => string | null;
  claudePath?: string;                    // default FOREMAN_CLAUDE, then "claude"
  model?: string;                         // default FOREMAN_CLAUDE_MODEL, then the tested model
  idleMs?: number;                        // kill the process after this long without a turn
  claudeHome?: string;                    // ~ that holds .claude.json and .claude/ (tests)
  skills?: string[];                      // skills to keep; default FOREMAN_OPUS_SKILLS
  contextLimit?: number;                  // window size; default the settings env or the table
  notify?: (title: string, body: string) => void;
  env?: NodeJS.ProcessEnv;                // extra env for the child (tests)
  now?: () => number;
}

export interface OpusManager extends OpusProvider {
  // Rebuilt history for a project (or all projects) from the session files.
  // The SSE stream carries live actions; this is how a fresh page gets the
  // ones that happened before it connected.
  actions(query?: ActionQuery): Action[];
  close(): Promise<void>;
}

export interface ActionQuery {
  project?: string;
  task?: string;
  actor?: string;
  kind?: string;
  before?: number;
}

type Rec = Record<string, unknown>;
type StopReason = "idle" | "interrupt" | "new";

interface SessionRecord {
  id: string;
  project: ProjectKey;
  startedAt: number;
  lastAt: number;
  firstMessage: string;
}

interface InitWaiter {
  resolve: (id: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface Runtime {
  project: ProjectKey;
  current: string | null;
  child: ChildProcessWithoutNullStreams | null;
  phase: OpusPhase;
  since: number;
  activity?: string;
  model: string | null;
  settings: ProjectSettings;             // what the next process spawns with
  restartAfterTurn: boolean;             // a settings change waits for the turn
  lastError?: string;
  rateLimit: RateWindows | null;
  sessions: Map<string, SessionRecord>;
  text: string;                          // the current session's stream lines
  parse: ClaudeParse;
  emitted: Map<string, string>;          // action id -> the JSON last sent
  lastState: string;
  stdoutBuf: string;
  stderr: string;
  messageStart: number | null;           // message_start of the current message
  messageFirst: number | null;           // its first content delta: when generation began
  messageId: string | null;              // its id, for the message_usage record
  messageUsage: Rec | null;              // its usage so far, from message_delta
  live: BuilderLive | null;              // what the model or a tool is doing right now
  thinkingStarts: Map<number, number>;   // block index -> content_block_start time
  thinkingTimes: Map<number, { start: number; end: number }>; // finished thinking blocks
  toolWrite: ToolWrite | null;           // the tool input that is streaming right now
  initWaiters: InitWaiter[];
  pending: Map<string, PermissionRequest>;
  idleTimer: NodeJS.Timeout | null;
}

interface ProjectSettings {
  model: string;
  effort: OpusEffort;
  permissionMode: OpusPermissionMode;
}

// A tool call whose input is still streaming: a large delegate_batch can take
// minutes to write, so the pane shows the phase and the bytes so far.
interface ToolWrite {
  index: number | undefined;  // content block index of the tool_use block
  name: string;               // the tool's real name
  bytes: number;              // input chars streamed so far
  since: number;              // when the input started streaming
  emittedAt: number;          // when the live state last showed a new byte count
}

interface FileParse {
  size: number;
  mtimeMs: number;
  parse: ClaudeParse;
}

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, Math.max(0, max - 1)) + "…" : flat;
}

function firstLine(s: string, max = 160): string {
  for (const line of s.split("\n")) {
    const t = line.trim();
    if (t) return clip(t, max);
  }
  return "";
}

// "mcp__foreman__wait_any" reads as "foreman.wait_any" in the pane.
function displayTool(name: string): string {
  const prefix = "mcp__foreman__";
  return name.startsWith(prefix) ? `foreman.${name.slice(prefix.length)}` : name;
}

function emptyParse(): ClaudeParse {
  return {
    actions: [],
    tokens: zeroTokens(),
    samples: [],
    costs: [],
    costUsd: 0,
    genMs: 0,
    genOutput: 0,
    contextTokens: null,
    context: {
      used: null,
      startupTokens: null,
      contextWindow: null,
      compactions: 0,
      lastCompactAt: null,
      skills: [],
      mcpServers: [],
      toolCount: 0,
    },
    lastText: "",
    stoppedWithQuestion: false,
    failed: false,
    lastError: null,
    sessionId: null,
    model: null,
    firstMessage: "",
    userMessages: 0,
    rateLimit: null,
    lastAt: null,
  };
}

function addBucket(target: UsageBucket, tokens: Tokens, costUsd: number): void {
  target.tokens.input += tokens.input;
  target.tokens.output += tokens.output;
  target.tokens.reasoning += tokens.reasoning;
  target.tokens.cacheRead += tokens.cacheRead;
  target.tokens.cacheWrite += tokens.cacheWrite;
  target.costUsd += costUsd;
}

// The local calendar day of a time, "YYYY-MM-DD": "today" is the user's
// today, not UTC's. A time that is not a real date has no day ("").
function dayOf(at: number): string {
  if (!Number.isFinite(at) || at < 0 || at > 253_402_300_799_999) return "";
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// A project key is 12 hex characters (core.projectKey). It names files under
// ~/.foreman/opus, so nothing else may reach the file system.
const PROJECT_KEY = /^[0-9a-f]{12}$/;

// ── what the child process is allowed to see ──

function readJson(file: string): Rec | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isRec(value) ? value : null;
  } catch {
    return null;
  }
}

function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// Every skill folder under ~/.claude/skills, minus `synced` (handled below) and
// minus the keep list. `~/.agents/skills` is scanned too: this machine keeps a
// second copy of some skills there, and a name left in either place still shows
// up in the session.
export function skillNamesToDisable(claudeHome: string, keep: string[]): string[] {
  const keepSet = new Set(keep);
  const off = new Set<string>();
  for (const base of [path.join(claudeHome, ".claude", "skills"), path.join(claudeHome, ".agents", "skills")]) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "synced") continue;
      if (!keepSet.has(entry.name)) off.add(entry.name);
    }
  }
  // The claude.ai account bundle: ~/.claude/skills/synced/<account>/<skill>. It
  // only loads once a session is signed in with the subscription, and its
  // skills answer to their bare name in skillOverrides.
  for (const account of listDirs(path.join(claudeHome, ".claude", "skills", "synced"))) {
    for (const name of listDirs(account)) {
      const bare = path.basename(name);
      if (!keepSet.has(bare)) off.add(bare);
    }
  }
  for (const name of BUNDLED_SKILLS) if (!keepSet.has(name)) off.add(name);
  return [...off].sort();
}

function listDirs(base: string): string[] {
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(base, entry.name));
  } catch {
    return [];
  }
}

// Plugins the account synced from claude.ai: ~/.claude/plugins/synced/<account>/
// <name or a uuid>/.claude-plugin/plugin.json. They load once a session is
// signed in, so they are turned off by "<name>@synced".
export function syncedPluginNames(claudeHome: string): string[] {
  const names = new Set<string>();
  for (const account of listDirs(path.join(claudeHome, ".claude", "plugins", "synced"))) {
    for (const dir of listDirs(account)) {
      const manifest = readJson(path.join(dir, ".claude-plugin", "plugin.json"));
      const name = manifest ? str(manifest.name) : "";
      names.add(name || path.basename(dir));
    }
  }
  return [...names].sort();
}

export interface SpawnConfig {
  mcpConfig: string;   // --mcp-config file, only the kept MCP servers
  settings: string;    // --settings file: user plugins and skills off
  attachments: string; // --add-dir for uploaded files
}

// The two files that slim the session down, written on every spawn so a
// changed ~/.claude.json or ~/.claude/settings.json is picked up.
export function writeSpawnConfig(home: string, claudeHome: string, keep: string[]): SpawnConfig {
  const dir = path.join(path.resolve(home), "opus");
  const mcpFile = path.join(dir, "mcp.json");
  const settingsFile = path.join(dir, "settings.json");

  const claudeJson = readJson(path.join(claudeHome, ".claude.json")) ?? {};
  const allServers = isRec(claudeJson.mcpServers) ? claudeJson.mcpServers : {};
  const mcpServers: Rec = {};
  for (const name of KEEP_MCP_SERVERS) {
    if (isRec(allServers[name])) mcpServers[name] = allServers[name];
  }
  writeJsonFile(mcpFile, { mcpServers });

  const settings = readJson(path.join(claudeHome, ".claude", "settings.json")) ?? {};
  const enabled = isRec(settings.enabledPlugins) ? settings.enabledPlugins : {};
  const enabledPlugins: Record<string, boolean> = {};
  for (const key of Object.keys(enabled)) enabledPlugins[key] = false;
  // Account-synced plugins are not keys of user settings; they are named here.
  for (const name of syncedPluginNames(claudeHome)) enabledPlugins[`${name}@synced`] = false;
  const skillOverrides: Record<string, "off"> = {};
  for (const name of skillNamesToDisable(claudeHome, keep)) skillOverrides[name] = "off";
  // The env block comes last so it overrides the user's: the subscription, not
  // whatever local model that file routes to.
  writeJsonFile(settingsFile, {
    enabledPlugins,
    disableBundledSkills: true,
    skillOverrides,
    env: ANTHROPIC_ENV,
  });

  return {
    mcpConfig: mcpFile,
    settings: settingsFile,
    attachments: path.join(path.resolve(home), "attachments"),
  };
}

// HOME, PATH and friends only, plus the FOREMAN_* vars, the Anthropic routing
// above, and whatever the caller adds (tests). A desktop app parent leaks
// CLAUDE_CODE_PLUGIN_DIRS and other CLAUDE_CODE_* values into every child, and
// its ANTHROPIC_* may point at a local gateway; none of that may reach Opus.
export function childEnv(extra?: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("FOREMAN_") && value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(ANTHROPIC_ENV)) env[key] = value;
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// FOREMAN_IDLE_MIN minutes, 60 by default; 0 turns the kill off.
export function idleMsFrom(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FOREMAN_IDLE_MIN;
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_MIN * 60_000;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_IDLE_MIN * 60_000;
  return Math.round(minutes * 60_000);
}

// FOREMAN_OPUS_SKILLS is a comma list; unset keeps the default four.
export function skillsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.FOREMAN_OPUS_SKILLS;
  if (raw === undefined) return [...DEFAULT_SKILLS];
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

export function createOpusManager(options: OpusManagerOptions): OpusManager {
  const home = path.resolve(options.home ?? C.HOME);
  const dir = path.join(home, "opus");
  const clock = options.now ?? Date.now;
  const idleMs = options.idleMs ?? idleMsFrom(options.env ?? process.env);
  const claudePath = options.claudePath ?? process.env.FOREMAN_CLAUDE ?? "claude";
  const model = options.model ?? process.env.FOREMAN_CLAUDE_MODEL ?? DEFAULT_MODEL;
  const claudeHome = path.resolve(options.claudeHome ?? process.env.HOME ?? os.homedir());
  const keepSkills = options.skills ?? skillsFromEnv(options.env ?? process.env);
  const notifyFn = options.notify ?? defaultNotify;
  const runtimes = new Map<ProjectKey, Runtime>();
  const listeners = new Set<(e: ServerEvent) => void>();
  const usageCache = new Map<string, FileParse>();
  const intents = new WeakMap<object, StopReason>();
  let closed = false;

  const stateFile = (project: ProjectKey): string => path.join(dir, `${project}.json`);
  const sessionFile = (project: ProjectKey, session: string): string =>
    path.join(dir, `${project}.${session}.jsonl`);

  function emit(event: ServerEvent): void {
    if (closed) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        /* one broken subscriber must not stop the others */
      }
    }
  }

  function sessionIds(project: ProjectKey): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const prefix = `${project}.`;
    const ids: string[] = [];
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(".jsonl")) continue;
      ids.push(name.slice(prefix.length, -".jsonl".length));
    }
    return ids;
  }

  function readSessionFile(project: ProjectKey, session: string): { text: string; parse: ClaudeParse } {
    let text = "";
    try {
      text = fs.readFileSync(sessionFile(project, session), "utf8");
    } catch {
      text = "";
    }
    return { text, parse: parseClaude(text, { project, session }) };
  }

  // A session file changes while a turn runs; usage re-parses only when its
  // size or mtime moved.
  function cachedParse(project: ProjectKey, session: string): ClaudeParse {
    const file = sessionFile(project, session);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return emptyParse();
    }
    const hit = usageCache.get(file);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.parse;
    const { parse } = readSessionFile(project, session);
    usageCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, parse });
    return parse;
  }

  function persistState(rt: Runtime): void {
    // Only a project the dashboard knows gets a state file.
    if (!PROJECT_KEY.test(rt.project) || options.projectRoot(rt.project) === null) return;
    const sessions = [...rt.sessions.values()].sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id));
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${stateFile(rt.project)}.tmp`;
      const state = {
        current: rt.current,
        sessions,
        model: rt.settings.model,
        effort: rt.settings.effort,
        permissionMode: rt.settings.permissionMode,
      };
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, stateFile(rt.project));
    } catch {
      /* the dashboard keeps working from memory */
    }
  }

  // A project's runtime. A key that is not a project key is refused before
  // it can name a file. A key projectRoot() does not know gets a runtime that
  // is read from disk but not kept, so a stray key never stays in memory and
  // never writes (see persistState). A state lookup for a project the store
  // has not published yet still works that way.
  function ensureRuntime(project: ProjectKey): Runtime {
    if (!PROJECT_KEY.test(project)) throw new Error(`bad project key ${JSON.stringify(project)}`);
    const known = runtimes.get(project);
    if (known) return known;
    const keep = options.projectRoot(project) !== null;

    const rt: Runtime = {
      project,
      current: null,
      child: null,
      phase: "offline",
      since: clock(),
      model: null,
      settings: { model, effort: DEFAULT_EFFORT, permissionMode: DEFAULT_PERMISSION_MODE },
      restartAfterTurn: false,
      rateLimit: null,
      sessions: new Map(),
      text: "",
      parse: emptyParse(),
      emitted: new Map(),
      lastState: "",
      stdoutBuf: "",
      stderr: "",
      messageStart: null,
      messageFirst: null,
      messageId: null,
      messageUsage: null,
      live: null,
      thinkingStarts: new Map(),
      thinkingTimes: new Map(),
      toolWrite: null,
      initWaiters: [],
      pending: new Map(),
      idleTimer: null,
    };
    if (keep) runtimes.set(project, rt);

    // The state file names the current session, remembers titles and holds the
    // model and effort the next process spawns with; the files on disk add any
    // session the state file lost.
    let current: string | null = null;
    let stored: Rec[] = [];
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(stateFile(project), "utf8"));
      if (isRec(raw)) {
        current = str(raw.current) || null;
        stored = Array.isArray(raw.sessions) ? raw.sessions.filter(isRec) : [];
        if (str(raw.model)) rt.settings.model = str(raw.model);
        const effort = str(raw.effort);
        if ((OPUS_EFFORTS as readonly string[]).includes(effort)) rt.settings.effort = effort as OpusEffort;
        const permissionMode = str(raw.permissionMode);
        if ((OPUS_PERMISSION_MODES as readonly string[]).includes(permissionMode)) {
          rt.settings.permissionMode = permissionMode as OpusPermissionMode;
        }
      }
    } catch {
      current = null;
    }
    for (const rec of stored) {
      const id = str(rec.id);
      if (!id) continue;
      rt.sessions.set(id, {
        id,
        project,
        startedAt: Number(rec.startedAt) || 0,
        lastAt: Number(rec.lastAt) || 0,
        firstMessage: str(rec.firstMessage),
      });
    }

    for (const id of sessionIds(project)) {
      const parsed = cachedParse(project, id);
      const existing = rt.sessions.get(id);
      rt.sessions.set(id, {
        id,
        project,
        startedAt: existing?.startedAt || parsed.actions[0]?.at || clock(),
        lastAt: Math.max(existing?.lastAt ?? 0, parsed.lastAt ?? 0),
        firstMessage: existing?.firstMessage || parsed.firstMessage,
      });
    }

    rt.current = current;
    if (current) {
      const { text, parse } = readSessionFile(project, current);
      rt.text = text;
      rt.parse = parse;
      rt.model = parse.model;
      rt.lastError = parse.failed ? parse.lastError ?? undefined : undefined;
      if (!rt.sessions.has(current)) {
        rt.sessions.set(current, {
          id: current,
          project,
          startedAt: parse.actions[0]?.at ?? clock(),
          lastAt: parse.lastAt ?? clock(),
          firstMessage: parse.firstMessage,
        });
      }
    }
    return rt;
  }

  // The runtime of a project the dashboard knows, for a change that must be
  // saved. An unknown project is an error, not a silent no-op.
  function knownRuntime(project: ProjectKey): Runtime {
    const rt = ensureRuntime(project);
    if (options.projectRoot(project) === null) throw new Error(`unknown project ${project}`);
    return rt;
  }

  // Context diagnostics for OpusState.context. Null until a model call has
  // reported usage: the window size alone says nothing yet.
  function contextOf(rt: Runtime, parse: ClaudeParse): OpusContext | null {
    const measured = parse.context.used;
    if (measured === null) return null;
    return {
      used: measured,
      limit:
        options.contextLimit ??
        parse.context.contextWindow ??
        MODEL_CONTEXT[parse.model ?? rt.settings.model] ??
        DEFAULT_CONTEXT,
      startupTokens: parse.context.startupTokens,
      compactions: parse.context.compactions,
      lastCompactAt: parse.context.lastCompactAt,
      skills: parse.context.skills,
      mcpServers: parse.context.mcpServers,
      toolCount: parse.context.toolCount,
    };
  }

  function stateOf(rt: Runtime, now: number): OpusState {
    const parse = rt.current ? rt.parse : emptyParse();
    const tokens = parse.tokens;
    const state: OpusState = {
      project: rt.project,
      sessionId: rt.current,
      phase: rt.phase,
      since: rt.since,
      model: rt.child !== null ? rt.model ?? rt.settings.model : rt.settings.model,
      tokens: { ...tokens },
      apiEquivCostUsd: parse.costUsd,
      speed: claudeSpeedOf(parse, now),
      contextTokens: parse.contextTokens,
      processAlive: rt.child !== null,
      effort: rt.settings.effort,
      permissionMode: rt.settings.permissionMode,
      live: rt.live,
      context: contextOf(rt, parse),
    };
    if (rt.activity) state.activity = rt.activity;
    if (rt.rateLimit) {
      const limit: { fiveHour?: RateWindow; sevenDay?: RateWindow } = {};
      if (rt.rateLimit.fiveHour) limit.fiveHour = rt.rateLimit.fiveHour;
      if (rt.rateLimit.sevenDay) limit.sevenDay = rt.rateLimit.sevenDay;
      state.rateLimit = limit;
    }
    if (rt.lastError) state.lastError = rt.lastError;
    return state;
  }

  function emitState(rt: Runtime): void {
    const state = stateOf(rt, clock());
    const json = JSON.stringify(state);
    if (json === rt.lastState) return;
    rt.lastState = json;
    emit({ type: "opus", data: state });
  }

  function setPhase(rt: Runtime, phase: OpusPhase, activity?: string): void {
    if (rt.phase !== phase) {
      rt.phase = phase;
      rt.since = clock();
    }
    if (activity !== undefined) rt.activity = activity;
    else if (phase === "idle" || phase === "offline" || phase === "asking_you") rt.activity = undefined;
    emitState(rt);
  }

  // The live line ("Thinking · 4s", "Writing Bash · 12 KB", "Waiting for
  // output · Bash ...") changes only when the phase, tool, title or byte count
  // changes; the browser counts the seconds.
  function setLive(rt: Runtime, live: BuilderLive | null): void {
    const same =
      rt.live === live ||
      (rt.live !== null &&
        live !== null &&
        rt.live.phase === live.phase &&
        rt.live.tool === live.tool &&
        rt.live.title === live.title &&
        rt.live.bytes === live.bytes);
    if (same) return;
    rt.live = live;
    emitState(rt);
  }

  function clearLive(rt: Runtime): void {
    setLive(rt, null);
  }

  function emitAction(rt: Runtime, action: Action): void {
    const json = JSON.stringify(action);
    if (rt.emitted.get(action.id) === json) return;
    rt.emitted.set(action.id, json);
    emit({ type: "action", data: action });
  }

  function appendLine(rt: Runtime, line: Rec): void {
    if (!rt.current) return;
    const text = JSON.stringify(line);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(sessionFile(rt.project, rt.current), text + "\n");
    } catch {
      /* memory still has it for this run */
    }
    rt.text += text + "\n";
  }

  function syncActions(rt: Runtime): void {
    if (!rt.current) return;
    rt.parse = parseClaude(rt.text, { project: rt.project, session: rt.current });
    for (const action of rt.parse.actions) emitAction(rt, action);
    const record = rt.sessions.get(rt.current);
    if (record) {
      record.lastAt = Math.max(record.lastAt, rt.parse.lastAt ?? 0);
      record.firstMessage = rt.parse.firstMessage || record.firstMessage;
      if (!record.startedAt) record.startedAt = rt.parse.actions[0]?.at ?? clock();
    }
  }

  function writeStdin(rt: Runtime, message: Rec): boolean {
    const child = rt.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  function clearIdle(rt: Runtime): void {
    if (rt.idleTimer) {
      clearTimeout(rt.idleTimer);
      rt.idleTimer = null;
    }
  }

  function scheduleIdle(rt: Runtime): void {
    clearIdle(rt);
    if (idleMs <= 0) return;
    rt.idleTimer = setTimeout(() => {
      rt.idleTimer = null;
      killProcess(rt, "idle");
    }, idleMs);
    rt.idleTimer.unref?.();
  }

  function failInitWaiters(rt: Runtime, error: Error): void {
    const waiters = rt.initWaiters;
    rt.initWaiters = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  // A permission request dies with the process that asked for it.
  function clearPending(rt: Runtime): void {
    if (!rt.pending.size) return;
    for (const id of rt.pending.keys()) emit({ type: "permission_resolved", id });
    rt.pending.clear();
  }

  function onExit(
    rt: Runtime,
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const reason = intents.get(child) ?? null;
    intents.delete(child);
    if (rt.child !== child) return; // a newer process replaced this one
    rt.child = null;
    rt.messageStart = null;
    rt.messageFirst = null;
    rt.messageId = null;
    rt.messageUsage = null;
    rt.toolWrite = null;
    rt.thinkingStarts.clear();
    rt.thinkingTimes.clear();
    clearLive(rt);
    clearIdle(rt);
    clearPending(rt);
    if (reason === "interrupt") {
      setPhase(rt, "idle");
      return;
    }
    if (reason === null && (code !== 0 || signal !== null)) {
      rt.lastError = firstLine(rt.stderr.slice(-STDERR_TAIL)) || `Claude Code exited with ${signal ?? code}`;
      failInitWaiters(rt, new Error(rt.lastError));
      setPhase(rt, "error");
      return;
    }
    // An idle or new-session stop, a clean exit, or a SIGTERM we asked for.
    failInitWaiters(rt, new Error("Claude Code exited before it started"));
    setPhase(rt, "offline");
  }

  function killProcess(rt: Runtime, reason: StopReason): void {
    const child = rt.child;
    rt.live = null;
    rt.toolWrite = null;
    rt.thinkingStarts.clear();
    rt.thinkingTimes.clear();
    if (!child || child.exitCode !== null) {
      rt.child = null;
      setPhase(rt, reason === "interrupt" ? "idle" : "offline");
      return;
    }
    intents.set(child, reason);
    try {
      child.kill(reason === "interrupt" ? "SIGINT" : "SIGTERM");
    } catch {
      /* already gone */
    }
    if (reason === "interrupt") {
      // The turn stops; the session is kept for the next message.
      setPhase(rt, "idle");
      return;
    }
    // Detach now so the next message starts a fresh process; the old one
    // gets SIGKILL if SIGTERM is ignored.
    rt.child = null;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, 3000);
    timer.unref?.();
    setPhase(rt, "offline");
  }

  // The slim launch: only the kept MCP servers, only the kept skills, a clean
  // environment, and no tools Opus never uses.
  function spawnedArgs(rt: Runtime, config: SpawnConfig): string[] {
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      // Thinking blocks arrive with an empty `thinking` string unless the CLI is
      // asked for summaries; the summary streams as thinking_delta and lands in
      // the final assistant message too.
      "--thinking-display",
      "summarized",
      "--model",
      rt.settings.model,
      "--effort",
      rt.settings.effort,
      // Auto mode runs safe actions without a card; risky ones still escalate
      // to the permission prompt below. Manual keeps the no-flag behaviour,
      // which asks for every tool outside the allow list.
      ...(rt.settings.permissionMode === "auto" ? ["--permission-mode", "auto"] : []),
      "--permission-prompts",
      "host",
      "--permission-prompt-tool",
      "stdio",
      "--strict-mcp-config",
      "--mcp-config",
      config.mcpConfig,
      "--settings",
      config.settings,
      "--add-dir",
      config.attachments,
      "--append-system-prompt",
      SYSTEM_PROMPT,
      "--disallowedTools",
      DISALLOWED_TOOLS,
      "--allowedTools",
      allowedTools(config.attachments),
    ];
    if (rt.current) args.push("--resume", rt.current);
    return args;
  }

  function ensureProcess(rt: Runtime): ChildProcessWithoutNullStreams {
    if (rt.child && rt.child.exitCode === null) return rt.child;
    const root = options.projectRoot(rt.project);
    if (!root) throw new Error(`unknown project ${rt.project}`);
    const config = writeSpawnConfig(home, claudeHome, keepSkills);
    try {
      fs.mkdirSync(config.attachments, { recursive: true });
    } catch {
      /* uploads create it; a missing path just means no attachments yet */
    }
    const child = spawn(claudePath, spawnedArgs(rt, config), {
      cwd: root,
      stdio: "pipe",
      env: childEnv(options.env),
    });
    rt.child = child;
    rt.stdoutBuf = "";
    rt.stderr = "";
    rt.rateLimit = null;
    // A new process already carries the saved settings; no restart is pending.
    rt.restartAfterTurn = false;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      rt.stdoutBuf += chunk;
      let cut = rt.stdoutBuf.indexOf("\n");
      while (cut >= 0) {
        const line = rt.stdoutBuf.slice(0, cut).trim();
        rt.stdoutBuf = rt.stdoutBuf.slice(cut + 1);
        if (line) onLine(rt, line, clock());
        cut = rt.stdoutBuf.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      rt.stderr = (rt.stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on("error", (error: Error) => {
      if (rt.child !== child) return;
      rt.child = null;
      rt.lastError = error.message;
      failInitWaiters(rt, error);
      setPhase(rt, "error");
    });
    child.on("exit", (code, signal) => onExit(rt, child, code, signal));
    child.stdin.on("error", () => {
      /* the CLI went away; the exit handler reports it */
    });
    return child;
  }

  function onLine(rt: Runtime, line: string, receivedAt: number): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // a CLI warning on stdout, not a stream line
    }
    if (!isRec(parsed)) return;
    const type = str(parsed.type);

    if (type === "stream_event") {
      const info = streamEventInfo(parsed);
      if (!info) return;
      if (info.kind === "start") {
        rt.messageStart = receivedAt;
        rt.messageFirst = null;
        rt.messageId = info.messageId ?? null;
        rt.messageUsage = null;
        rt.toolWrite = null;
        // Thinking timings belong to one assistant message: a new one starts now.
        rt.thinkingStarts.clear();
        rt.thinkingTimes.clear();
        return;
      }
      if (info.kind === "usage") {
        // The message's usage so far, final when message_stop arrives. It is
        // written to the session file at the end of the message so the parser
        // has the real output count (the assistant lines of a split message
        // only repeat the message_start placeholder).
        rt.messageUsage = info.usage ?? null;
        return;
      }
      if (info.kind === "stop") {
        const record: Rec = { type: "message_usage", t: receivedAt };
        if (rt.messageId) record.id = rt.messageId;
        if (rt.messageUsage) record.usage = rt.messageUsage;
        rt.messageStart = null;
        rt.messageId = null;
        rt.messageUsage = null;
        rt.toolWrite = null;
        if (record.id !== undefined && record.usage !== undefined && rt.current) {
          appendLine(rt, record);
          syncActions(rt);
          emitState(rt);
        }
        return;
      }
      if (info.kind === "block_start") {
        if (info.blockType === "thinking" && info.index !== undefined) {
          rt.thinkingStarts.set(info.index, receivedAt);
          setLive(rt, { phase: "thinking", since: receivedAt });
        }
        if (info.blockType === "tool_use") {
          // A tool call's input streams next: minutes for a big delegate_batch.
          const name = info.blockName || "tool";
          rt.toolWrite = { index: info.index, name, bytes: 0, since: receivedAt, emittedAt: receivedAt };
          setLive(rt, { phase: "writing", tool: displayTool(name), bytes: 0, since: receivedAt });
        }
        return;
      }
      if (info.kind === "block_stop") {
        const start = info.index === undefined ? undefined : rt.thinkingStarts.get(info.index);
        if (info.index !== undefined && start !== undefined) {
          rt.thinkingStarts.delete(info.index);
          rt.thinkingTimes.set(info.index, { start, end: receivedAt });
          clearLive(rt);
        }
        const write = rt.toolWrite;
        if (write && (info.index === undefined || info.index === write.index)) {
          // The input is complete: the tool runs as soon as the CLI starts it.
          rt.toolWrite = null;
          setLive(rt, { phase: "tool", tool: displayTool(write.name), since: receivedAt });
        }
        return;
      }
      // The first content delta of the message (text, thinking or tool input)
      // is when the model started emitting tokens: the generation clock.
      if (rt.messageFirst === null) rt.messageFirst = receivedAt;
      if (info.text) {
        emit({ type: "opus_text", project: rt.project, text: info.text });
        if (rt.phase !== "needs_permission" && rt.phase !== "thinking") setPhase(rt, "thinking");
      } else if (info.inputBytes !== undefined && rt.toolWrite) {
        // Tool input: the pane shows how much has been written, at most once a
        // second (the event stream carries one delta per fragment).
        const write = rt.toolWrite;
        write.bytes += info.inputBytes;
        if (receivedAt - write.emittedAt >= LIVE_BYTES_MS) {
          write.emittedAt = receivedAt;
          setLive(rt, { phase: "writing", tool: displayTool(write.name), bytes: write.bytes, since: write.since });
        }
      }
      return;
    }

    if (type === "system") {
      if (parsed.subtype === "init") {
        const id = str(parsed.session_id);
        if (str(parsed.model)) rt.model = str(parsed.model);
        if (id && !rt.current) {
          rt.current = id;
          rt.text = "";
          rt.parse = emptyParse();
          rt.emitted.clear();
        }
        if (id && !rt.sessions.has(id)) {
          rt.sessions.set(id, { id, project: rt.project, startedAt: clock(), lastAt: clock(), firstMessage: "" });
        }
        // The init line holds the skills, MCP servers and tools of this process;
        // the session file keeps it so a restart can still show them.
        if (rt.current) {
          appendLine(rt, { ...parsed, t: receivedAt });
          syncActions(rt);
        }
        const waiters = rt.initWaiters;
        rt.initWaiters = [];
        for (const waiter of waiters) {
          clearTimeout(waiter.timer);
          waiter.resolve(id);
        }
        persistState(rt);
        emitState(rt);
        return;
      }
      if (parsed.subtype === "compact_boundary") {
        appendLine(rt, { ...parsed, t: receivedAt });
        syncActions(rt);
        emitState(rt);
      }
      return;
    }

    if (type === "rate_limit_event") {
      const limit = isRec(parsed.rate_limit_info) ? parsed.rate_limit_info : null;
      const windows = limit && isRec(limit.unifiedWindows) ? limit.unifiedWindows : null;
      if (windows) {
        const next: RateWindows = {};
        const five = isRec(windows.five_hour) ? windows.five_hour : null;
        const seven = isRec(windows.seven_day) ? windows.seven_day : null;
        if (five) {
          next.fiveHour = { utilization: Number(five.utilization) || 0, resetsAt: (Number(five.resetsAt) || 0) * 1000 };
        }
        if (seven) {
          next.sevenDay = { utilization: Number(seven.utilization) || 0, resetsAt: (Number(seven.resetsAt) || 0) * 1000 };
        }
        if (next.fiveHour || next.sevenDay) rt.rateLimit = next;
      }
      appendLine(rt, { ...parsed, t: receivedAt });
      emitState(rt);
      return;
    }

    if (type === "control_request") {
      const request = isRec(parsed.request) ? parsed.request : null;
      const id = str(parsed.request_id);
      if (!request || !id || request.subtype !== "can_use_tool") return;
      const tool = str(request.tool_name) || "tool";
      const permission: PermissionRequest = {
        id,
        project: rt.project,
        tool,
        input: request.input ?? {},
        askedAt: receivedAt,
      };
      const description = str(request.description) || firstLine(JSON.stringify(request.input ?? {}), 120);
      if (description) permission.description = description;
      rt.pending.set(id, permission);
      emit({ type: "permission", data: permission });
      clearLive(rt);
      setPhase(rt, "needs_permission", `allow ${tool}?`);
      try {
        notifyFn("Opus needs a tool", `${tool}: ${description || "no description"}`);
      } catch {
        /* notifications are best effort */
      }
      return;
    }

    if (type === "assistant") {
      const message = isRec(parsed.message) ? parsed.message : {};
      const content = Array.isArray(message.content) ? message.content : [];
      // With --include-partial-messages the CLI also sends unfinished
      // snapshots of the message. Only a stop_reason means the message is done:
      // a thinking block may still be streaming until then.
      const complete = str(message.stop_reason) !== "";
      const record: Rec = { ...parsed, t: receivedAt };
      if (rt.messageStart !== null) record.tStart = rt.messageStart;
      if (rt.messageFirst !== null) record.tFirst = rt.messageFirst;
      // Thinking timings by block index: parse/claude.ts turns them into the
      // duration of each "Thought for 7s" row.
      const thinkingTimes = [...rt.thinkingTimes.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, span]) => ({ index, start: span.start, end: span.end }));
      if (thinkingTimes.length > 0) record.thinkingTimes = thinkingTimes;
      appendLine(rt, record);
      syncActions(rt);
      if (complete) {
        rt.thinkingStarts.clear();
        rt.thinkingTimes.clear();
      }
      const tool = content.find((block): block is Rec => isRec(block) && block.type === "tool_use");
      if (tool) {
        const name = str(tool.name);
        const input = isRec(tool.input) ? tool.input : {};
        const label =
          str(input.command) ||
          str(input.description) ||
          str(input.pattern) ||
          str(input.file_path) ||
          str(input.task_id) ||
          str(input.task) ||
          "";
        setPhase(rt, phaseFor(name), clip(`${name} ${label}`.trim(), 120));
        // A finished tool call with no result yet: the pane shows it waiting.
        // Foreman tools read as "foreman.diff", not the raw MCP name.
        if (complete) {
          rt.toolWrite = null;
          const live: BuilderLive = { phase: "tool", tool: displayTool(name), since: receivedAt };
          if (label) live.title = clip(label, 120);
          setLive(rt, live);
        }
      } else {
        setPhase(rt, "thinking");
        if (complete) {
          rt.toolWrite = null;
          clearLive(rt);
        }
      }
      emitState(rt);
      return;
    }

    if (type === "user") {
      const message = isRec(parsed.message) ? parsed.message : {};
      if (typeof message.content === "string") return; // our own record, kept below
      appendLine(rt, { ...parsed, t: receivedAt });
      syncActions(rt);
      rt.toolWrite = null;
      clearLive(rt);
      setPhase(rt, "thinking");
      emitState(rt);
      return;
    }

    if (type === "result") {
      appendLine(rt, { ...parsed, t: receivedAt });
      syncActions(rt);
      rt.messageStart = null;
      rt.messageFirst = null;
      rt.messageId = null;
      rt.messageUsage = null;
      rt.toolWrite = null;
      rt.thinkingStarts.clear();
      rt.thinkingTimes.clear();
      clearLive(rt);
      if (rt.parse.failed && rt.parse.lastError) rt.lastError = rt.parse.lastError;
      else rt.lastError = undefined;
      const phase = rt.parse.failed ? "error" : phaseAfterTurn(rt.parse.lastText);
      setPhase(rt, phase);
      if (phase === "asking_you") {
        try {
          notifyFn("Opus asked you a question", firstLine(rt.parse.lastText) || "It is waiting for you.");
        } catch {
          /* notifications are best effort */
        }
      }
      if (rt.current) {
        const record = rt.sessions.get(rt.current);
        if (record) record.lastAt = clock();
      }
      persistState(rt);
      emitState(rt);
      if (rt.restartAfterTurn) {
        // A settings change waited for this turn. Stop now; the next message
        // resumes the same session with the new model and effort.
        rt.restartAfterTurn = false;
        killProcess(rt, "new");
      } else {
        scheduleIdle(rt);
      }
      return;
    }

    if (type === "error") {
      appendLine(rt, { ...parsed, t: receivedAt });
      syncActions(rt);
      if (rt.parse.lastError) rt.lastError = rt.parse.lastError;
      clearLive(rt);
      setPhase(rt, "error");
    }
  }

  function waitInit(rt: Runtime): Promise<string> {
    if (rt.current) return Promise.resolve(rt.current);
    return new Promise<string>((resolve, reject) => {
      const waiter: InitWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          rt.initWaiters = rt.initWaiters.filter((w) => w !== waiter);
          killProcess(rt, "new");
          rt.lastError = "Claude Code did not start";
          setPhase(rt, "error");
          reject(new Error(rt.lastError));
        }, INIT_TIMEOUT_MS),
      };
      waiter.timer.unref?.();
      rt.initWaiters.push(waiter);
    });
  }

  // The user turn as the CLI wants it: one image block per image, then the text
  // with one `Attached: <path> (<type>, <size>)` line per file. Non-images are
  // passed by path only.
  function userContent(body: string, attachments: Attachment[]): string | Rec[] {
    if (attachments.length === 0) return body;
    const blocks: Rec[] = [];
    for (const attachment of attachments) {
      if (!attachment.isImage) continue;
      let data: string;
      try {
        data = fs.readFileSync(attachment.path).toString("base64");
      } catch {
        continue; // the file went away; the text line still names it
      }
      blocks.push({ type: "image", source: { type: "base64", media_type: attachment.type, data } });
    }
    const lines = attachments.map((a) => `Attached: ${a.path} (${a.type}, ${a.size})`);
    blocks.push({ type: "text", text: [body, ...lines].join("\n") });
    return blocks;
  }

  async function send(project: ProjectKey, text: string, attachments: Attachment[] = []): Promise<string> {
    const body = text.trim();
    if (!body) throw new Error("text is required");
    const rt = ensureRuntime(project);
    if (rt.phase === "needs_permission") throw new Error("Opus is waiting for a permission answer");
    const at = clock();
    ensureProcess(rt);
    // The CLI prints its init line only after the first message, so write the
    // message first and learn the session id from init.
    const sent = writeStdin(rt, { type: "user", message: { role: "user", content: userContent(body, attachments) } });
    if (!sent) {
      rt.lastError = "could not write to the Claude Code process";
      setPhase(rt, "error");
      throw new Error(rt.lastError);
    }
    await waitInit(rt);
    if (!rt.current) throw new Error("Claude Code started without a session id");

    clearIdle(rt);
    const names = attachments.map((a) => a.name);
    const record: Rec = { type: "user", message: { role: "user", content: body }, t: at };
    if (names.length > 0) record.attachments = names;
    appendLine(rt, record);
    syncActions(rt);
    const action: Action = {
      id: `opus:${rt.current}:user:${rt.parse.userMessages}`,
      at,
      project,
      actor: "you",
      kind: "message",
      title: firstLine(body),
      status: "ok",
    };
    // The pane reads this as the attachment chips: names only, one per line.
    if (names.length > 0) action.output = names.join("\n");
    emitAction(rt, action);
    setPhase(rt, "thinking");
    persistState(rt);
    return "Sent to Opus.";
  }

  // Model and effort per project. Offline: save for the next process. Idle: stop
  // the process now so the next message resumes with the new flags. Mid-turn:
  // stop when the turn ends.
  async function setSettings(project: ProjectKey, settings: OpusSettings): Promise<string> {
    const rt = knownRuntime(project);
    if (settings.model === undefined && settings.effort === undefined && settings.permissionMode === undefined) {
      throw new Error("model, effort or permissionMode is required");
    }
    if (settings.model !== undefined && !OPUS_MODELS.some((entry) => entry.id === settings.model)) {
      throw new Error(`unknown model ${settings.model}`);
    }
    if (settings.effort !== undefined && !OPUS_EFFORTS.includes(settings.effort)) {
      throw new Error(`unknown effort ${settings.effort}`);
    }
    if (
      settings.permissionMode !== undefined &&
      !(OPUS_PERMISSION_MODES as readonly string[]).includes(settings.permissionMode)
    ) {
      throw new Error(`unknown permission mode ${settings.permissionMode}`);
    }
    if (settings.model !== undefined) rt.settings.model = settings.model;
    if (settings.effort !== undefined) rt.settings.effort = settings.effort;
    if (settings.permissionMode !== undefined) rt.settings.permissionMode = settings.permissionMode;
    persistState(rt);
    const used = `${rt.settings.model} at ${rt.settings.effort} effort, permissions ${
      rt.settings.permissionMode === "manual" ? "ask" : "auto"
    }`;
    const alive = rt.child !== null && rt.child.exitCode === null;
    if (alive && turnRunning(rt)) {
      rt.restartAfterTurn = true;
      emitState(rt);
      return `${used} applies after this turn: the session restarts then and keeps its history.`;
    }
    if (alive) {
      killProcess(rt, "new");
      return `${used}: the process restarted. Your next message resumes this session.`;
    }
    emitState(rt);
    return `Saved. Your next message starts this session with ${used}.`;
  }

  // A turn is running between a user message and the result line; a pending
  // permission request belongs to that turn.
  function turnRunning(rt: Runtime): boolean {
    if (rt.child === null) return false;
    switch (rt.phase) {
      case "thinking":
      case "tool":
      case "waiting_builders":
      case "reviewing":
      case "merging":
      case "needs_permission":
        return true;
      default:
        return rt.messageStart !== null;
    }
  }

  async function newSession(project: ProjectKey): Promise<string> {
    const rt = knownRuntime(project);
    killProcess(rt, "new");
    clearPending(rt);
    rt.current = null;
    rt.text = "";
    rt.parse = emptyParse();
    rt.emitted.clear();
    rt.messageStart = null;
    rt.messageFirst = null;
    rt.messageId = null;
    rt.messageUsage = null;
    rt.toolWrite = null;
    rt.thinkingStarts.clear();
    rt.thinkingTimes.clear();
    rt.live = null;
    rt.lastError = undefined;
    rt.activity = undefined;
    rt.restartAfterTurn = false;
    clearIdle(rt);
    setPhase(rt, "offline");
    persistState(rt);
    return "New session. Your next message starts it.";
  }

  async function interrupt(project: ProjectKey): Promise<string> {
    const rt = ensureRuntime(project);
    if (!rt.child) throw new Error("Opus is not running");
    killProcess(rt, "interrupt");
    return "Interrupted. The session is kept.";
  }

  async function resolvePermission(id: string, allow: boolean, message?: string): Promise<string> {
    let found: { rt: Runtime; permission: PermissionRequest } | null = null;
    for (const rt of runtimes.values()) {
      const permission = rt.pending.get(id);
      if (permission) {
        found = { rt, permission };
        break;
      }
    }
    if (!found) throw new Error(`unknown permission request ${id}`);
    const { rt, permission } = found;
    if (!rt.child) throw new Error("the Claude Code process is not running");
    // Allow needs the original input back unchanged; deny carries a message.
    const response = allow
      ? { behavior: "allow", updatedInput: permission.input }
      : { behavior: "deny", message: message || "Denied from dashboard" };
    const written = writeStdin(rt, {
      type: "control_response",
      response: { subtype: "success", request_id: id, response },
    });
    rt.pending.delete(id);
    emit({ type: "permission_resolved", id });
    if (!written) {
      rt.lastError = "could not answer the permission request";
      setPhase(rt, "error");
      throw new Error(rt.lastError);
    }

    appendLine(rt, { type: "opus_permission", request_id: id, tool: permission.tool, allow, t: clock() });
    syncActions(rt);
    const action: Action = {
      id: `opus:${rt.current ?? ""}:permission:${id}`,
      at: clock(),
      project: rt.project,
      actor: "opus",
      kind: "permission",
      title: `${allow ? "allowed" : "denied"} ${permission.tool}`,
      status: allow ? "ok" : "error",
    };
    if (permission.description) action.output = permission.description;
    emitAction(rt, action);
    setPhase(rt, rt.pending.size ? "needs_permission" : "thinking");
    return allow ? `Allowed ${permission.tool}.` : `Denied ${permission.tool}.`;
  }

  function usage(): Usage["opus"] {
    const result = zeroOpusUsage();
    const byProject: Record<ProjectKey, UsageBucket> = {};
    const day = dayOf(clock());
    const month = day.slice(0, 7);
    let totalGenOutput = 0;
    let totalGenMs = 0;

    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const dot = name.indexOf(".");
      if (dot <= 0) continue;
      const project = name.slice(0, dot);
      const session = name.slice(dot + 1, -".jsonl".length);
      const parsed = cachedParse(project, session);

      byProject[project] ??= zeroUsageBucket();
      addBucket(byProject[project], parsed.tokens, parsed.costUsd);

      // Tokens land on the day their message ran; cost on the day its turn
      // ended. Both are per message, so a session that spans midnight splits.
      for (const sample of parsed.samples) {
        const sampleDay = dayOf(sample.at);
        if (sampleDay === day) addBucket(result.today, sample.tokens, 0);
        if (sampleDay.slice(0, 7) === month) addBucket(result.month, sample.tokens, 0);
      }
      for (const cost of parsed.costs) {
        const costDay = dayOf(cost.at);
        if (costDay === day) result.today.costUsd += cost.costUsd;
        if (costDay.slice(0, 7) === month) result.month.costUsd += cost.costUsd;
      }
      totalGenOutput += parsed.genOutput;
      totalGenMs += parsed.genMs;
    }

    result.byProject = byProject;
    // Generation speed of every Opus call that recorded one, all-time: output
    // tokens over the time the model spent emitting them.
    result.avgTokPerSec = totalGenMs >= 1000 ? totalGenOutput / (totalGenMs / 1000) : null;
    return result;
  }

  function sessions(project: ProjectKey): OpusSessionInfo[] {
    const rt = ensureRuntime(project);
    return [...rt.sessions.values()]
      .sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id))
      .map((record) => ({
        id: record.id,
        project: record.project,
        startedAt: record.startedAt,
        lastAt: record.lastAt,
        firstMessage: record.firstMessage || "Empty session",
        current: record.id === rt.current,
      }));
  }

  // Every project that has a state file or a session file on disk.
  function knownProjects(): ProjectKey[] {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const keys = new Set<ProjectKey>(runtimes.keys());
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const dot = name.indexOf(".");
      if (dot > 0 && PROJECT_KEY.test(name.slice(0, dot))) keys.add(name.slice(0, dot));
    }
    return [...keys];
  }

  function actions(query: ActionQuery = {}): Action[] {
    if (query.project !== undefined && !PROJECT_KEY.test(query.project)) return [];
    const projects = query.project ? [query.project] : knownProjects();
    const list: Action[] = [];
    for (const project of projects) {
      const rt = ensureRuntime(project);
      if (query.task) list.push(...rt.parse.actions.filter((a) => a.task === query.task));
      else list.push(...rt.parse.actions);
    }
    let filtered = list;
    if (query.actor) filtered = filtered.filter((a) => a.actor === query.actor);
    if (query.kind) filtered = filtered.filter((a) => a.kind === query.kind);
    const before = query.before;
    if (typeof before === "number" && Number.isFinite(before)) {
      filtered = filtered.filter((a) => a.at < before);
    }
    return filtered.sort((a, b) => a.at - b.at);
  }

  return {
    states(projects: ProjectKey[]): OpusState[] {
      const now = clock();
      return projects.map((project) => stateOf(ensureRuntime(project), now));
    },
    permissions(): PermissionRequest[] {
      const list: PermissionRequest[] = [];
      for (const rt of runtimes.values()) list.push(...rt.pending.values());
      return list.sort((a, b) => a.askedAt - b.askedAt);
    },
    usage,
    sessions,
    actions,
    send,
    setSettings,
    newSession,
    interrupt,
    resolvePermission,
    subscribe(fn: (e: ServerEvent) => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    close(): Promise<void> {
      closed = true;
      const children: ChildProcessWithoutNullStreams[] = [];
      for (const rt of runtimes.values()) {
        clearIdle(rt);
        if (rt.child) {
          intents.set(rt.child, "new");
          children.push(rt.child);
          try {
            rt.child.kill("SIGTERM");
          } catch {
            /* already gone */
          }
          rt.child = null;
        }
      }
      listeners.clear();
      if (!children.length) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let left = children.length;
        const done = (): void => {
          left -= 1;
          if (left <= 0) resolve();
        };
        for (const child of children) {
          if (child.exitCode !== null) done();
          else {
            child.once("exit", done);
            const timer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                /* already gone */
              }
              done();
            }, 2000);
            timer.unref?.();
          }
        }
      });
    },
  };
}