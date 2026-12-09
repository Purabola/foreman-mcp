// The OpenCode background service, as the dashboard sees it.
//
// The desktop app and `opencode-cli` share one background server. Foreman can
// start it for a builder and stop it again after an idle spell, but it must be
// careful: the same server backs the OpenCode desktop app. So it only stops a
// service it started itself, and only while the app is not running.
//
// This module also owns the two cheap reads the dashboard shows:
//   - the OpenCode Go usage limits (every 60 s), and
//   - each running builder's context window (every 15 s).
// Both go over the service's HTTP API with its own password, which is read from
// the state file the CLI writes. Nothing here ever logs that password.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as C from "../../src/core.js";
import type {
  BuilderContext,
  BuilderLive,
  ContextPart,
  GoWindow,
  OpencodeGoUsage,
  ServicesState,
  TaskState,
} from "../shared/types.ts";

const ACTIVE_STATES = new Set<TaskState>(["queued", "starting", "running", "reviewing"]);
const STATUS_EVERY_MS = 30_000;
const USAGE_EVERY_MS = 60_000;
const CONTEXT_EVERY_MS = 15_000;
// Live status is the only read that must feel immediate. It runs for running
// builders only: the whole poll is skipped when none is running.
const LIVE_EVERY_MS = 2_000;
const APP_CACHE_MS = 5_000;
const REQUEST_TIMEOUT_MS = 5_000;
const LIVE_TITLE_MAX = 80;

export interface ServiceBuilder {
  session?: string;
  state: TaskState;
  cwd?: string; // the builder's worktree, to trim `cd <worktree> &&` from titles
}

// The seam between the store and the service. The stub lets the store and the
// HTTP tests run without ever touching a real service.
export interface ServiceProvider {
  state(): ServicesState;
  usage(): OpencodeGoUsage | null;
  context(session: string): BuilderContext | undefined;
  live(session: string): BuilderLive | null;
  notifyBuilders(builders: ServiceBuilder[]): void;
  subscribe(fn: () => void): () => void;
  start(): Promise<void>;
  close(): void;
}

export interface ServiceManager extends ServiceProvider {
  readonly idleMinutes: number;
  tick(force?: boolean): Promise<void>;
}

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (args: string[]) => CommandResult;

export interface ServiceManagerOptions {
  now?: () => number;
  command?: CommandRunner;
  appRunning?: () => boolean;
  http?: (apiPath: string) => Promise<unknown>;
  timers?: boolean;
  idleMinutes?: number;
  env?: NodeJS.ProcessEnv;
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function goWindowOf(value: unknown): GoWindow | null {
  if (!isRec(value)) return null;
  const percent = numberOf(value.percent);
  const limited = value.limited;
  const resetsAt = numberOf(value.resetsAt);
  if (percent === null || typeof limited !== "boolean" || resetsAt === null) return null;
  return { percent, limited, resetsAt };
}

// {"data":{"workspace":...,"go":{"rolling":{...},"weekly":{...},"monthly":{...}}}}
export function parseUsage(raw: unknown, now: number): OpencodeGoUsage | null {
  if (!isRec(raw)) return null;
  const data = isRec(raw.data) ? raw.data : raw;
  const go = isRec(data.go) ? data.go : null;
  if (!go) return null;
  const rolling = goWindowOf(go.rolling);
  const weekly = goWindowOf(go.weekly);
  const monthly = goWindowOf(go.monthly);
  if (!rolling || !weekly || !monthly) return null;
  const workspace = isRec(data.workspace) ? data.workspace : null;
  const usageURL = workspace ? stringOf(workspace.usageURL) : "";
  return { rolling, weekly, monthly, usageURL: usageURL || null, fetchedAt: now };
}

function contextParts(value: unknown): ContextPart[] {
  if (!Array.isArray(value)) return [];
  const parts: ContextPart[] = [];
  for (const item of value) {
    if (!isRec(item)) continue;
    const label = stringOf(item.label);
    if (!label) continue;
    parts.push({ label, tokens: numberOf(item.tokens) ?? 0 });
  }
  return parts;
}

// {"data":{"compactionCount":0,"window":{...},"prompt":{"system":[...],"tools":[...]}}}
export function parseContext(raw: unknown, now: number): BuilderContext | null {
  if (!isRec(raw)) return null;
  const data = isRec(raw.data) ? raw.data : raw;
  const window = isRec(data.window) ? data.window : null;
  if (!window) return null;
  const used = numberOf(window.measured);
  const limit = numberOf(window.limit);
  if (used === null || limit === null) return null;
  const model = isRec(window.model) ? stringOf(window.model.id) : "";
  const prompt = isRec(data.prompt) ? data.prompt : null;
  const tools = prompt ? prompt.tools : null;
  let toolsTokens = 0;
  for (const part of contextParts(tools)) toolsTokens += part.tokens;
  return {
    used,
    limit,
    compactAt: numberOf(window.compactionTrigger),
    compactions: numberOf(data.compactionCount) ?? 0,
    system: contextParts(prompt ? prompt.system : null),
    toolsTokens,
    model,
    measuredAt: now,
  };
}

// ── live status ──
//
// `opencode run --format json` writes a tool event only after the tool has
// finished, so a running command is invisible in events.jsonl. The service's
// own message endpoint has the live picture:
//
//   GET /api/session/{sessionID}/message?limit=1&order=desc
//     -> { data: [newest message] } with content parts. A tool part carries
//        state.status "running" and time.ran while it executes; a reasoning
//        part has time.created but no time.completed while the model thinks.
//   GET /api/session/active
//     -> { data: { "ses_...": { type: "running" } } } for live sessions.
//
// The SSE stream at /api/event exists, but it did not deliver session part
// events for a plain `opencode run` session (only server.connected and other
// locations' events arrived), so live status polls instead: every 2 s, and
// only for builders that are running.

const LIVE_INPUT_KEYS = [
  "command", "cmd", "script", "code", "path", "filePath", "file_path",
  "pattern", "query", "url", "description",
];
const CD_PREFIX = /^\s*cd\s+(?:"([^"]*)"|'([^']*)'|(\S+))\s*(?:&&|;)\s*/;

function liveTitle(input: Rec, cwd?: string): string {
  let raw = "";
  for (const key of LIVE_INPUT_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      raw = value.trim();
      break;
    }
  }
  if (!raw) {
    for (const value of Object.values(input)) {
      if (typeof value === "string" && value.trim()) {
        raw = value.trim();
        break;
      }
      if (typeof value === "number") {
        raw = String(value);
        break;
      }
    }
  }
  let line = raw.split("\n").map((part) => part.trim()).find((part) => part) ?? "";
  if (!line) return "";
  const match = CD_PREFIX.exec(line);
  if (match) {
    const target = (match[1] ?? match[2] ?? match[3] ?? "").replace(/\/+$/, "");
    const root = (cwd ?? "").replace(/\/+$/, "");
    if (root && (target === root || target.startsWith(root + "/"))) {
      line = line.slice(match[0].length).trim();
    }
  }
  return line.length > LIVE_TITLE_MAX ? line.slice(0, LIVE_TITLE_MAX - 1) + "…" : line;
}

/**
 * The live status of one builder from its newest service message. Pure: the
 * caller passes the parsed answer, whether the service lists the session as
 * running, and the clock.
 */
export function parseLive(
  raw: unknown,
  active: boolean,
  ctx: { cwd?: string },
  now: number,
): BuilderLive | null {
  if (!active || !isRec(raw)) return null;
  const list = Array.isArray(raw.data) ? raw.data : Array.isArray(raw) ? raw : [];
  const message = list.find(isRec);
  if (!message) return null;
  const parts = Array.isArray(message.content) ? message.content.filter(isRec) : [];

  let runningTool: Rec | null = null;
  let openReasoning: Rec | null = null;
  for (const part of parts) {
    const type = stringOf(part.type);
    if (type === "tool") {
      const state = isRec(part.state) ? part.state : null;
      const status = state ? stringOf(state.status) : "";
      if (status === "running" || status === "pending") runningTool = part;
    } else if (type === "reasoning") {
      const time = isRec(part.time) ? part.time : null;
      if (time && numberOf(time.completed) === null && numberOf(time.end) === null) {
        openReasoning = part;
      }
    }
  }

  if (runningTool) {
    const state = isRec(runningTool.state) ? runningTool.state : {};
    const input = isRec(state.input) ? state.input : {};
    const time = isRec(runningTool.time) ? runningTool.time : {};
    const tool = stringOf(runningTool.name) || stringOf(runningTool.tool) || "tool";
    const title = liveTitle(input, ctx.cwd);
    const since = numberOf(time.ran) ?? numberOf(time.created) ?? now;
    return title ? { phase: "tool", tool, title, since } : { phase: "tool", tool, since };
  }

  const type = stringOf(message.type);
  const time = isRec(message.time) ? message.time : {};

  // A step that already carries `finish` is done; nothing is live even if a
  // part is missing its own end time.
  if (type === "assistant" && message.finish !== undefined) return null;

  if (openReasoning) {
    const partTime = isRec(openReasoning.time) ? openReasoning.time : {};
    return {
      phase: "thinking",
      since: numberOf(partTime.created) ?? numberOf(partTime.start) ?? numberOf(time.created) ?? now,
    };
  }
  // A user message that the model has not answered yet, or an assistant step
  // with no part so far, is the model reading the prompt.
  if (type === "user") return { phase: "thinking", since: numberOf(time.created) ?? now };
  if (type === "assistant" && message.finish === undefined) {
    return { phase: "thinking", since: numberOf(time.created) ?? now };
  }
  return null;
}

function activeSessions(raw: unknown): Set<string> {
  const sessions = new Set<string>();
  if (!isRec(raw) || !isRec(raw.data)) return sessions;
  for (const key of Object.keys(raw.data)) if (key.startsWith("ses")) sessions.add(key);
  return sessions;
}

function sameGo(a: OpencodeGoUsage, b: OpencodeGoUsage): boolean {
  const sameWindow = (x: GoWindow, y: GoWindow): boolean =>
    x.percent === y.percent && x.limited === y.limited && x.resetsAt === y.resetsAt;
  return (
    sameWindow(a.rolling, b.rolling) &&
    sameWindow(a.weekly, b.weekly) &&
    sameWindow(a.monthly, b.monthly) &&
    a.usageURL === b.usageURL
  );
}

function sameContext(a: BuilderContext, b: BuilderContext): boolean {
  if (
    a.used !== b.used ||
    a.limit !== b.limit ||
    a.compactAt !== b.compactAt ||
    a.compactions !== b.compactions ||
    a.toolsTokens !== b.toolsTokens ||
    a.model !== b.model ||
    a.system.length !== b.system.length
  ) {
    return false;
  }
  for (let i = 0; i < a.system.length; i++) {
    if (a.system[i].label !== b.system[i].label || a.system[i].tokens !== b.system[i].tokens) return false;
  }
  return true;
}

// `service status` and `service stop` are status reads: they answer at once or
// not at all, so 5 s. Starting the service and the api calls may work for a
// while, so they get 20 s. Either way the child is killed at the deadline.
const STATUS_TIMEOUT_MS = 5_000;
const CALL_TIMEOUT_MS = 20_000;

function defaultCommand(): CommandRunner {
  return (args: string[]): CommandResult => {
    const cli = C.opencodePath();
    if (!cli) return { status: -1, stdout: "", stderr: "the OpenCode CLI was not found" };
    const statusLike = args[0] === "service" && args[1] !== "start";
    try {
      const stdout = execFileSync(cli, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: statusLike ? STATUS_TIMEOUT_MS : CALL_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      return { status: 0, stdout: String(stdout), stderr: "" };
    } catch (error) {
      const failed = error as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      return {
        status: typeof failed.status === "number" ? failed.status : -1,
        stdout: failed.stdout === undefined ? "" : String(failed.stdout),
        stderr: failed.stderr === undefined ? "" : String(failed.stderr),
      };
    }
  };
}

// The desktop app's main process is "OpenCode" (Contents/MacOS/OpenCode). The
// helpers it leaves behind do not count: they can outlive a quit.
function defaultAppRunning(): boolean {
  const patterns: string[][] = [
    ["-x", "OpenCode"],
    ["-f", "/OpenCode.app/Contents/MacOS/OpenCode"],
  ];
  for (const args of patterns) {
    try {
      execFileSync("pgrep", args, { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, killSignal: "SIGKILL" });
      return true;
    } catch {
      /* no match for this pattern */
    }
  }
  return false;
}

function serviceStateFile(): string {
  const base =
    process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim()
      ? path.join(process.env.XDG_STATE_HOME, "opencode")
      : path.join(os.homedir(), ".local", "state", "opencode");
  return path.join(base, "service.json");
}

function defaultHttp(): (apiPath: string) => Promise<unknown> {
  return async (apiPath: string): Promise<unknown> => {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(serviceStateFile(), "utf8")) as unknown;
    } catch {
      throw new Error("the OpenCode service state is not readable");
    }
    if (!isRec(raw)) throw new Error("the OpenCode service state is not readable");
    const url = stringOf(raw.url);
    const password = stringOf(raw.password);
    if (!url || !password) throw new Error("the OpenCode service is not running");

    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const response = await fetch(new URL(apiPath, url), {
      headers: { authorization: auth, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`the OpenCode service answered ${response.status}`);
    return (await response.json()) as unknown;
  };
}

export function createServiceStub(): ServiceProvider {
  return {
    state: () => ({
      opencode: { state: "unknown", startedByForeman: false, idleSince: null, stopsAt: null },
      idleMinutes: 60,
    }),
    usage: () => null,
    context: () => undefined,
    live: () => null,
    notifyBuilders: () => {},
    subscribe: () => () => {},
    start: async () => {},
    close: () => {},
  };
}

export function createServiceManager(options: ServiceManagerOptions = {}): ServiceManager {
  const clock = options.now ?? Date.now;
  const command = options.command ?? defaultCommand();
  const env = options.env ?? process.env;
  const idleMinutes = (() => {
    if (typeof options.idleMinutes === "number" && Number.isFinite(options.idleMinutes)) return options.idleMinutes;
    const fromEnv = Number(env.FOREMAN_IDLE_MIN);
    return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 60;
  })();
  const http = options.http ?? defaultHttp();
  const appProbe = options.appRunning ?? defaultAppRunning;
  const timers = options.timers !== false;

  let state: ServicesState["opencode"]["state"] = "unknown";
  let startedByForeman = false;
  let idleSince: number | null = null;
  let usage: OpencodeGoUsage | null = null;
  let builders: ServiceBuilder[] = [];
  const contexts = new Map<string, BuilderContext>();
  const lives = new Map<string, BuilderLive>();
  const listeners = new Set<() => void>();

  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;
  let lastStatusAt = 0;
  let lastUsageAt = 0;
  let lastContextAt = 0;
  let nextStartAllowedAt = 0;

  let appCache: { at: number; value: boolean } | null = null;

  function hasActive(list: ServiceBuilder[] = builders): boolean {
    return list.some((builder) => ACTIVE_STATES.has(builder.state));
  }

  function appRunning(): boolean {
    const at = clock();
    if (appCache && at - appCache.at < APP_CACHE_MS) return appCache.value;
    let value = false;
    try {
      value = appProbe();
    } catch {
      value = false;
    }
    appCache = { at, value };
    return value;
  }

  function stopsAt(): number | null {
    if (idleSince === null || !startedByForeman || appRunning()) return null;
    return idleSince + idleMinutes * 60_000;
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* one broken subscriber must not stop the others */
      }
    }
  }

  function scheduleTick(): void {
    if (!timers) return;
    const handle = setTimeout(() => {
      void tick();
    }, 0);
    handle.unref?.();
  }

  function updateIdle(now: number): void {
    if (hasActive()) {
      idleSince = null;
    } else if (idleSince === null) {
      idleSince = now;
    }
  }

  function statusNow(): ServicesState["opencode"]["state"] {
    const result = command(["service", "status"]);
    const text = `${result.stdout}\n${result.stderr}`.trim();
    if (/https?:\/\/\S+/.test(text)) return "running";
    if (/stopped|not running/i.test(text)) return "stopped";
    return result.status === 0 ? "stopped" : "unknown";
  }

  async function startService(now: number): Promise<void> {
    if (now < nextStartAllowedAt) return;
    nextStartAllowedAt = now + STATUS_EVERY_MS;
    state = "starting";
    const result = command(["service", "start"]);
    if (result.status === 0) startedByForeman = true;
    const after = statusNow();
    if (after === "running") state = "running";
    else if (after === "unknown") state = "unknown";
    else state = "starting";
  }

  async function pollUsage(now: number): Promise<boolean> {
    if (state !== "running") return false;
    let raw: unknown = null;
    try {
      raw = await http("/api/experimental/usage/limits");
    } catch {
      const result = command(["api", "experimental.usage.limits"]);
      if (result.status !== 0) return false;
      try {
        raw = JSON.parse(result.stdout) as unknown;
      } catch {
        return false;
      }
    }
    const next = parseUsage(raw, now);
    if (!next) {
      if (usage !== null) {
        usage = null;
        return true;
      }
      return false;
    }
    if (usage && sameGo(usage, next)) return false;
    usage = next;
    return true;
  }

  async function pollContexts(now: number): Promise<boolean> {
    if (state !== "running") return false;
    const running: (ServiceBuilder & { session: string })[] = [];
    for (const builder of builders) {
      if (builder.state === "running" && builder.session) {
        running.push({ session: builder.session, state: builder.state });
      }
    }
    let changed = false;
    for (const builder of running) {
      let raw: unknown = null;
      try {
        raw = await http(
          `/api/experimental/session/${encodeURIComponent(builder.session)}/context/usage`,
        );
      } catch {
        const result = command([
          "api",
          "experimental.session.contextUsage",
          "--param",
          `sessionID=${builder.session}`,
        ]);
        if (result.status !== 0) continue;
        try {
          raw = JSON.parse(result.stdout) as unknown;
        } catch {
          continue;
        }
      }
      const next = parseContext(raw, now);
      if (!next) continue;
      const previous = contexts.get(builder.session);
      if (!previous || !sameContext(previous, next)) {
        contexts.set(builder.session, next);
        changed = true;
      }
    }
    return changed;
  }

  // Live status for running builders only. A stopped builder's entry is
  // dropped, so the UI never shows a stale "Waiting for output" on a task that
  // already ended. The same phase polled twice keeps its `since`, so the store
  // sees no change and emits no builder event.
  async function pollLive(now: number): Promise<boolean> {
    const running: (ServiceBuilder & { session: string })[] = [];
    for (const builder of builders) {
      if (builder.state === "running" && builder.session) {
        running.push({ ...builder, session: builder.session });
      }
    }
    const wanted = new Set(running.map((builder) => builder.session));
    let changed = false;
    for (const session of [...lives.keys()]) {
      if (!wanted.has(session)) {
        lives.delete(session);
        changed = true;
      }
    }
    if (!running.length || state !== "running") return changed;

    // The active list is an optimisation: if it cannot be read, a running
    // builder is assumed active (a brief false "Thinking" is better than a
    // builder that looks stuck).
    let active: Set<string> | null = null;
    try {
      active = activeSessions(await http("/api/session/active"));
    } catch {
      active = null;
    }

    for (const builder of running) {
      let raw: unknown;
      try {
        raw = await http(
          `/api/session/${encodeURIComponent(builder.session)}/message?limit=1&order=desc`,
        );
      } catch {
        continue;
      }
      const next = parseLive(raw, active === null || active.has(builder.session), { cwd: builder.cwd }, now);
      const previous = lives.get(builder.session) ?? null;
      if (next === null) {
        if (previous !== null) {
          lives.delete(builder.session);
          changed = true;
        }
        continue;
      }
      if (
        !previous ||
        previous.phase !== next.phase ||
        previous.tool !== next.tool ||
        previous.title !== next.title ||
        previous.since !== next.since
      ) {
        lives.set(builder.session, next);
        changed = true;
      }
    }
    return changed;
  }

  async function tick(force = false): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const now = clock();
      updateIdle(now);
      const active = hasActive();
      let changed = false;

      const statusDue =
        force || now - lastStatusAt >= STATUS_EVERY_MS || (active && state !== "running" && state !== "starting");
      if (statusDue) {
        lastStatusAt = now;
        const next = statusNow();
        if (next !== state) {
          // A freshly started service can report "stopped" for a moment; leave
          // it in "starting" and let the next poll decide.
          if (!(state === "starting" && next === "stopped" && now < nextStartAllowedAt)) {
            state = next;
            if (next !== "running") {
              usage = null;
              // The service went away (or was stopped elsewhere): foreman no
              // longer owns whatever starts next.
              startedByForeman = false;
            }
            changed = true;
          }
        }
      }

      if (active && (state === "stopped" || state === "unknown")) {
        await startService(now);
        changed = true;
      }

      if (state === "running") {
        if (!active) {
          const at = stopsAt();
          if (at !== null && now >= at) {
            const result = command(["service", "stop"]);
            if (result.status === 0 || statusNow() === "stopped") {
              state = "stopped";
              usage = null;
              startedByForeman = false;
              changed = true;
            }
          }
        }
        if (state === "running" && (force || now - lastUsageAt >= USAGE_EVERY_MS)) {
          lastUsageAt = now;
          if (await pollUsage(now)) changed = true;
        }
        if (state === "running" && (force || now - lastContextAt >= CONTEXT_EVERY_MS)) {
          lastContextAt = now;
          if (await pollContexts(now)) changed = true;
        }
      } else if (usage !== null) {
        usage = null;
        changed = true;
      }

      if (await pollLive(now)) changed = true;

      if (changed) notify();
    } finally {
      ticking = false;
    }
  }

  async function start(): Promise<void> {
    updateIdle(clock());
    if (timers && timer === null) {
      timer = setInterval(() => {
        void tick();
      }, LIVE_EVERY_MS);
      timer.unref?.();
    }
    lastStatusAt = clock();
    const first = statusNow();
    if (first === "running") {
      state = "running";
      startedByForeman = false;
    } else if (first === "stopped") {
      state = "stopped";
      await startService(clock());
    } else {
      state = "unknown";
    }
    notify();
  }

  return {
    idleMinutes,

    state(): ServicesState {
      return {
        opencode: {
          state,
          startedByForeman,
          idleSince,
          stopsAt: stopsAt(),
        },
        idleMinutes,
      };
    },

    usage(): OpencodeGoUsage | null {
      return usage;
    },

    context(session: string): BuilderContext | undefined {
      return contexts.get(session);
    },

    live(session: string): BuilderLive | null {
      return lives.get(session) ?? null;
    },

    notifyBuilders(list: ServiceBuilder[]): void {
      const hadActive = hasActive();
      builders = list.slice();
      // A builder that stopped at this refresh must not keep a live entry: the
      // store reads live() in the same build, before this list arrives.
      const runningSessions = new Set(
        builders.filter((builder) => builder.state === "running" && builder.session).map((builder) => builder.session),
      );
      for (const session of [...lives.keys()]) {
        if (!runningSessions.has(session)) lives.delete(session);
      }
      const active = hasActive();
      updateIdle(clock());
      if (timers && ((active && (state === "stopped" || state === "unknown")) || (hadActive && !active))) {
        scheduleTick();
      }
    },

    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    start,

    tick,

    close(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      listeners.clear();
    },
  };
}
