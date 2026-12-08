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
import path from "node:path";
import * as C from "../../src/core.js";
import type {
  Action,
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
import { notify as defaultNotify } from "./notify.ts";
import { phaseAfterTurn, phaseFor, parseClaude, streamEventInfo } from "./parse/claude.ts";
import type { ClaudeParse, RateWindows } from "./parse/claude.ts";
import { zeroOpusUsage, zeroTokens, zeroUsageBucket } from "./opus-stub.ts";
import type { OpusProvider } from "./opus-stub.ts";

const DEFAULT_MODEL = "claude-opus-5-5";
const IDLE_KILL_MS = 30 * 60_000; // keep a live process this long after a turn
const INIT_TIMEOUT_MS = 20_000;
const STDERR_TAIL = 4000;
const SYSTEM_PROMPT =
  "You are the foreman orchestrator. Follow the foreman skill at ~/.claude/skills/foreman/SKILL.md for this whole session. " +
  "The user talks to you through the foreman web dashboard; they cannot answer AskUserQuestion, so ask questions in plain text and end your turn.";
const DISALLOWED_TOOLS = "Edit,Write,NotebookEdit,AskUserQuestion";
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
  "TodoWrite",
  "mcp__foreman__*",
  ...BASH_RULES.map((rule) => `Bash(${rule}:*)`),
].join(",");

export interface OpusManagerOptions {
  home?: string;                          // foreman home; default C.HOME
  projectRoot: (project: ProjectKey) => string | null;
  claudePath?: string;                    // default FOREMAN_CLAUDE, then "claude"
  model?: string;                         // default FOREMAN_CLAUDE_MODEL, then the tested model
  idleMs?: number;                        // kill the process after this long without a turn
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
  lastError?: string;
  rateLimit: RateWindows | null;
  sessions: Map<string, SessionRecord>;
  text: string;                          // the current session's stream lines
  parse: ClaudeParse;
  emitted: Map<string, string>;          // action id -> the JSON last sent
  lastState: string;
  stdoutBuf: string;
  stderr: string;
  messageStart: number | null;
  initWaiters: InitWaiter[];
  pending: Map<string, PermissionRequest>;
  idleTimer: NodeJS.Timeout | null;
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

function emptyParse(): ClaudeParse {
  return {
    actions: [],
    tokens: zeroTokens(),
    samples: [],
    costs: [],
    costUsd: 0,
    modelMs: 0,
    contextTokens: null,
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

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function createOpusManager(options: OpusManagerOptions): OpusManager {
  const dir = path.join(path.resolve(options.home ?? C.HOME), "opus");
  const clock = options.now ?? Date.now;
  const idleMs = options.idleMs ?? IDLE_KILL_MS;
  const claudePath = options.claudePath ?? process.env.FOREMAN_CLAUDE ?? "claude";
  const model = options.model ?? process.env.FOREMAN_CLAUDE_MODEL ?? DEFAULT_MODEL;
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
    const sessions = [...rt.sessions.values()].sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id));
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${stateFile(rt.project)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ current: rt.current, sessions }, null, 2));
      fs.renameSync(tmp, stateFile(rt.project));
    } catch {
      /* the dashboard keeps working from memory */
    }
  }

  function ensureRuntime(project: ProjectKey): Runtime {
    const known = runtimes.get(project);
    if (known) return known;

    const rt: Runtime = {
      project,
      current: null,
      child: null,
      phase: "offline",
      since: clock(),
      model: null,
      rateLimit: null,
      sessions: new Map(),
      text: "",
      parse: emptyParse(),
      emitted: new Map(),
      lastState: "",
      stdoutBuf: "",
      stderr: "",
      messageStart: null,
      initWaiters: [],
      pending: new Map(),
      idleTimer: null,
    };
    runtimes.set(project, rt);

    // The state file names the current session and remembers titles; the
    // files on disk add any session the state file lost.
    let current: string | null = null;
    let stored: Rec[] = [];
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(stateFile(project), "utf8"));
      if (isRec(raw)) {
        current = str(raw.current) || null;
        stored = Array.isArray(raw.sessions) ? raw.sessions.filter(isRec) : [];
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

  function stateOf(rt: Runtime, now: number): OpusState {
    const parse = rt.current ? rt.parse : emptyParse();
    const tokens = parse.tokens;
    const avgTokPerSec = parse.modelMs >= 1000 ? tokens.output / (parse.modelMs / 1000) : null;
    const recent = parse.samples.filter((sample) => sample.at > now - 60_000);
    const recentTokPerSec = recent.length
      ? recent.reduce((n, sample) => n + sample.tokens.output, 0) / 60
      : null;
    const state: OpusState = {
      project: rt.project,
      sessionId: rt.current,
      phase: rt.phase,
      since: rt.since,
      model: rt.model,
      tokens: { ...tokens },
      apiEquivCostUsd: parse.costUsd,
      speed: { avgTokPerSec, recentTokPerSec },
      contextTokens: parse.contextTokens,
      processAlive: rt.child !== null,
      effort: "high", // placeholder: refined by the Opus task
      context: null, // placeholder: refined by the Opus task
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

  function spawnedArgs(rt: Runtime): string[] {
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--model",
      model,
      "--permission-prompts",
      "host",
      "--permission-prompt-tool",
      "stdio",
      "--append-system-prompt",
      SYSTEM_PROMPT,
      "--disallowedTools",
      DISALLOWED_TOOLS,
      "--allowedTools",
      ALLOWED_TOOLS,
    ];
    if (rt.current) args.push("--resume", rt.current);
    return args;
  }

  function ensureProcess(rt: Runtime): ChildProcessWithoutNullStreams {
    if (rt.child && rt.child.exitCode === null) return rt.child;
    const root = options.projectRoot(rt.project);
    if (!root) throw new Error(`unknown project ${rt.project}`);
    const child = spawn(claudePath, spawnedArgs(rt), {
      cwd: root,
      stdio: "pipe",
      env: { ...process.env, ...options.env },
    });
    rt.child = child;
    rt.stdoutBuf = "";
    rt.stderr = "";
    rt.rateLimit = null;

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
        return;
      }
      if (info.kind === "stop") {
        rt.messageStart = null;
        return;
      }
      if (info.text) {
        emit({ type: "opus_text", project: rt.project, text: info.text });
        if (rt.phase !== "needs_permission" && rt.phase !== "thinking") setPhase(rt, "thinking");
      }
      return;
    }

    if (type === "system") {
      if (parsed.subtype !== "init") return;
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
      setPhase(rt, "needs_permission", `allow ${tool}?`);
      try {
        notifyFn("Opus needs a tool", `${tool}: ${description || "no description"}`);
      } catch {
        /* notifications are best effort */
      }
      return;
    }

    if (type === "assistant") {
      const record: Rec = { ...parsed, t: receivedAt };
      if (rt.messageStart !== null) record.tStart = rt.messageStart;
      appendLine(rt, record);
      syncActions(rt);
      const message = isRec(parsed.message) ? parsed.message : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const tool = content.find((block): block is Rec => isRec(block) && block.type === "tool_use");
      if (tool) {
        const name = str(tool.name);
        const input = isRec(tool.input) ? tool.input : {};
        const label = str(input.command) || str(input.description) || str(input.pattern) || str(input.file_path) || "";
        setPhase(rt, phaseFor(name), clip(`${name} ${label}`.trim(), 120));
      } else {
        setPhase(rt, "thinking");
      }
      emitState(rt);
      return;
    }

    if (type === "user") {
      const message = isRec(parsed.message) ? parsed.message : {};
      if (typeof message.content === "string") return; // our own record, kept below
      appendLine(rt, { ...parsed, t: receivedAt });
      syncActions(rt);
      setPhase(rt, "thinking");
      emitState(rt);
      return;
    }

    if (type === "result") {
      appendLine(rt, { ...parsed, t: receivedAt });
      syncActions(rt);
      rt.messageStart = null;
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
      scheduleIdle(rt);
      return;
    }

    if (type === "error") {
      appendLine(rt, { ...parsed, t: receivedAt });
      syncActions(rt);
      if (rt.parse.lastError) rt.lastError = rt.parse.lastError;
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

  async function send(project: ProjectKey, text: string): Promise<string> {
    const body = text.trim();
    if (!body) throw new Error("text is required");
    const rt = ensureRuntime(project);
    if (rt.phase === "needs_permission") throw new Error("Opus is waiting for a permission answer");
    const at = clock();
    ensureProcess(rt);
    // The CLI prints its init line only after the first message, so write the
    // message first and learn the session id from init.
    const sent = writeStdin(rt, { type: "user", message: { role: "user", content: body } });
    if (!sent) {
      rt.lastError = "could not write to the Claude Code process";
      setPhase(rt, "error");
      throw new Error(rt.lastError);
    }
    await waitInit(rt);
    if (!rt.current) throw new Error("Claude Code started without a session id");

    clearIdle(rt);
    appendLine(rt, { type: "user", message: { role: "user", content: body }, t: at });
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
    const rest = body.split("\n").slice(1).join("\n").trim();
    if (rest) action.output = rest;
    emitAction(rt, action);
    setPhase(rt, "thinking");
    persistState(rt);
    return "Sent to Opus.";
  }

  async function newSession(project: ProjectKey): Promise<string> {
    const rt = ensureRuntime(project);
    killProcess(rt, "new");
    clearPending(rt);
    rt.current = null;
    rt.text = "";
    rt.parse = emptyParse();
    rt.emitted.clear();
    rt.messageStart = null;
    rt.lastError = undefined;
    rt.activity = undefined;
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
    let totalOutput = 0;
    let totalModelMs = 0;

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
      totalOutput += parsed.tokens.output;
      totalModelMs += parsed.modelMs;
    }

    result.byProject = byProject;
    result.avgTokPerSec = totalModelMs >= 1000 ? totalOutput / (totalModelMs / 1000) : null;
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
      if (dot > 0) keys.add(name.slice(0, dot));
    }
    return [...keys];
  }

  function actions(query: ActionQuery = {}): Action[] {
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