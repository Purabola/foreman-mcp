// The dashboard's view of foreman state: one Snapshot built from ~/.foreman,
// plus the action history, live change events and the task diff.
//
// The store is the only reader of foreman files. It reads them through
// src/core.js (never a copy of its logic), caches every parse by file size and
// mtime so an unchanged refresh is almost free, and compares each new
// snapshot with the previous one to emit only what changed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as C from "../../src/core.js";
import type {
  Action,
  Builder,
  FileDiff,
  OpusState,
  Plan,
  PlanStep,
  PlanStepStatus,
  PermissionRequest,
  Project,
  ProjectKey,
  Question,
  ServerEvent,
  Snapshot,
  TaskDetail,
  TaskDiff,
  TaskDiffStat,
  TaskState,
  Tokens,
  Usage,
  UsageBucket,
} from "../shared/types.ts";
import { parseUnifiedDiff } from "./parse/diff.ts";
import { parseForemanLog } from "./parse/foreman.ts";
import { parseOpencode, speedOf } from "./parse/opencode.ts";
import type { OpencodeParse } from "./parse/opencode.ts";
import { GIT_TIMEOUT_MS, gitAsync } from "./git.ts";
import { createOpusStub, zeroOpusUsage, zeroTokens, zeroUsageBucket } from "./opus-stub.ts";
import type { OpusProvider } from "./opus-stub.ts";
import { isBenchRoot, readProjects } from "./projects.ts";
import { createServiceStub } from "./services.ts";
import type { ServiceBuilder, ServiceProvider } from "./services.ts";

const BRANCH_TTL_MS = 10_000;
// A failed refresh is logged at most once a minute: the 3 s timer would
// otherwise fill web.log with the same line.
const FAIL_LOG_EVERY_MS = 60_000;
// A full snapshot build slower than this is logged to web.log, once a minute
// at most. FOREMAN_SLOW_BUILD_MS overrides it (read when a store is made).
const SLOW_BUILD_MS = 200;
const SLOW_LOG_EVERY_MS = 60_000;
// The untracked side of a task diff: at most this many files, none bigger
// than this, and this many git processes at a time.
const UNTRACKED_MAX = 200;
const UNTRACKED_FILE_MAX = 1024 * 1024;
const UNTRACKED_CONCURRENCY = 4;
// Git calls a file binary when its first 8000 bytes hold a NUL byte.
const BINARY_SNIFF = 8000;
// Times outside this range are bad data, not dates.
const TIME_MAX = 253_402_300_799_999; // 9999-12-31
// A branch that could not be read is not retried on every refresh: inside a
// folder macOS blocks, each try would otherwise spawn a child every 3 s.
const BRANCH_FAIL_TTL_MS = 60_000;
const DIFF_MAX = 2 * 1024 * 1024;
const DEV_NULL = "/dev/null";
const TERMINAL_STATES = new Set<TaskState>(["done", "merged", "discarded", "stopped", "failed"]);
const TASK_STATES = new Set<string>(["queued", "starting", "running", "reviewing", "done", "merged", "discarded", "stopped", "failed"]);
const STEP_STATUSES = new Set<string>(["todo", "doing", "done", "blocked", "dropped"]);

// ── the file shapes written by src/core.js and src/server.js ──

interface TaskMeta {
  id?: string;
  title?: string;
  mode?: string;
  files?: unknown;
  project?: string;
  session?: string;
  route?: string;           // who billed the last builder run: "go" or "deepseek"
  model?: string;           // the last run's model, with its effort as #variant
  effort?: string | null;   // the effort the planner asked for (max runs capped)
  depends_on?: unknown;
  plan_step?: string | null;
  created?: string;
  state?: string;
  cwd?: string;
  branch?: string | null;
  base?: string | null;
  mergeCommit?: string;
  started?: string;
  runStarted?: string;
  progress?: string;
  progressAt?: string;
  stallReported?: string | null;
  waiting?: string;
}

interface QuestionFile {
  question?: string;
  options?: unknown;
  my_default?: string;
  t?: string;
}

interface AnswerFile {
  text?: string;
  t?: string;
  by?: string;
}

interface DoneFile {
  summary?: string;
  risks?: string;
  artifacts?: unknown;
  t?: string;
}

interface PlanFile {
  project?: string;
  goal?: string;
  steps?: unknown;
  updated?: string;
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// The local calendar day of a time, "YYYY-MM-DD", or null for a time that is
// not a real date. Local, not UTC: "today" is the user's today.
export function localDay(at: number): string | null {
  if (!Number.isFinite(at) || at < 0 || at > TIME_MAX) return null;
  const d = new Date(at);
  return `${String(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// Files the dashboard server writes itself under the foreman home. A change
// there must not trigger a refresh. `name` is relative to the home.
export function isOwnFile(name: string | null | undefined): boolean {
  if (!name) return false;
  const rel = String(name).split(path.sep).join("/");
  if (rel === "web.log") return true;
  return ["attachments", "opus", "taken"].some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

function taskState(raw: string | undefined): TaskState {
  return raw && TASK_STATES.has(raw) ? (raw as TaskState) : "queued";
}

// Git for reading only, with a deadline and a kill (see git.ts): a blocked
// folder must not hang the dashboard. Status is returned instead of thrown
// because `git diff --no-index` exits 1 when the files differ, which is
// success here.
//
// The output is not trimmed. Diff bodies and NUL-separated file lists need
// every byte: a trim cuts a last context line that is a single space, and a
// file name that starts or ends with a space.
async function gitReadRaw(cwd: string, args: string[], timeoutMs: number): Promise<{ status: number; out: string }> {
  const result = await gitAsync(cwd, args, { timeoutMs });
  return { status: result.status, out: result.stdout };
}

// What to do with one untracked file before any git runs: diff it, list it
// as binary, or skip it (too big, gone, or not a plain file).
function untrackedKind(file: string): "diff" | "binary" | "skip" {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return "skip";
  }
  if (stat.isSymbolicLink()) return "diff";
  if (!stat.isFile() || stat.size > UNTRACKED_FILE_MAX) return "skip";
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(Math.min(BINARY_SNIFF, stat.size));
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, read).includes(0) ? "binary" : "diff";
  } catch {
    return "skip";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// Same rule as src/snapshot.js: a running builder is stalled once its last
// reported stall is not older than its last event.
function isStalled(meta: TaskMeta, lastEventAt: number | null): boolean {
  if (meta.state !== "running" || !meta.stallReported) return false;
  const reported = parseTime(meta.stallReported);
  if (reported === null) return false;
  return lastEventAt === null || lastEventAt <= reported;
}

function planSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: PlanStep[] = [];
  for (const item of raw) {
    if (!isRec(item)) continue;
    const id = str(item.id);
    if (!id) continue;
    const status = str(item.status);
    const step: PlanStep = {
      id,
      title: str(item.title) || id,
      status: STEP_STATUSES.has(status) ? (status as PlanStepStatus) : "todo",
    };
    if (str(item.note)) step.note = str(item.note);
    steps.push(step);
  }
  return steps;
}

// ── the parse cache ──

interface CacheEntry {
  size: number;
  mtimeMs: number;
  extra: string;
  value: unknown;
}

interface FileCache {
  read<T>(file: string, extra: string, parse: (text: string) => T): T | null;
  clear(): void;
}

function createFileCache(): FileCache {
  const entries = new Map<string, CacheEntry>();
  return {
    read<T>(file: string, extra: string, parse: (text: string) => T): T | null {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        entries.delete(file);
        return null;
      }
      if (!stat.isFile()) return null;
      const hit = entries.get(file);
      if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs && hit.extra === extra) {
        return hit.value as T;
      }
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
      let value: T;
      try {
        value = parse(text);
      } catch {
        return null;
      }
      entries.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, extra, value });
      return value;
    },
    clear(): void {
      entries.clear();
    },
  };
}

// ── the public store ──

export interface ActionQuery {
  project?: string;
  task?: string;
  actor?: string;
  kind?: string;
  before?: number;
  limit?: number;
}

export interface StoreOptions {
  home?: string;
  opus?: OpusProvider;
  services?: ServiceProvider;
  watch?: boolean;
  now?: () => number;
  /** Deadline for one git read; tests shorten it. Default 5 s. */
  gitTimeoutMs?: number;
  /** One line for web.log. Default: append to <home>/web.log. */
  log?: (line: string) => void;
  /** The user's home, where the bench folders live. Tests replace it. */
  benchHome?: string;
  /**
   * false: build the snapshot later with start(). The HTTP server listens
   * first and reads project data after, so a slow disk can never delay
   * server.listen.
   */
  start?: boolean;
}

export interface Store {
  readonly home: string;
  snapshot(): Snapshot;
  detail(taskId: string): TaskDetail | null;
  actions(query?: ActionQuery): Action[];
  taskDiff(taskId: string): Promise<TaskDiff | null>;
  /** Added and deleted line counts only: what the Diffs pane's list shows. */
  taskDiffStat(taskId: string): Promise<TaskDiffStat | null>;
  refresh(): void;
  /** Load (or reload) project data and begin watching. Safe to call twice. */
  start(): void;
  subscribe(fn: (e: ServerEvent) => void): () => void;
  close(): void;
}

interface BuildState {
  snap: Snapshot;
  actions: Action[];
  builders: Map<string, Builder>;
  questions: Map<string, Question[]>;
  actionIds: Set<string>;
  serviceBuilders: ServiceBuilder[];
}

function emptyParse(): OpencodeParse {
  return { actions: [], tokens: zeroTokens(), costUsd: 0, genMs: 0, genOutput: 0, outputSamples: [], steps: [], lastAt: null };
}

// What a builder's tokens would cost on the DeepSeek API, because the OpenCode
// Go route is a subscription and reports $0. USD per million tokens for
// DeepSeek V4.1 Flash, off-peak rates from api-docs.deepseek.com/quick_start/pricing
// (peak hours are 2x these). Reasoning tokens are billed as output; `input` is
// the cache-miss input. Same table as src/core.js BUILDER_PRICES.
export const API_PRICES_PER_MTOK = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } as const;

export function apiCostOf(tokens: Tokens): number {
  const p = API_PRICES_PER_MTOK;
  return (
    (tokens.input * p.input +
      (tokens.output + tokens.reasoning) * p.output +
      tokens.cacheRead * p.cacheRead +
      tokens.cacheWrite * p.cacheWrite) /
    1_000_000
  );
}

function zeroBuilderBucket(): UsageBucket {
  return { ...zeroUsageBucket(), apiCostUsd: 0 };
}

function addBucket(target: UsageBucket, tokens: Tokens, costUsd: number): void {
  target.apiCostUsd = (target.apiCostUsd ?? 0) + apiCostOf(tokens);
  target.tokens.input += tokens.input;
  target.tokens.output += tokens.output;
  target.tokens.reasoning += tokens.reasoning;
  target.tokens.cacheRead += tokens.cacheRead;
  target.tokens.cacheWrite += tokens.cacheWrite;
  target.costUsd += costUsd;
}

export function createStore(options: StoreOptions = {}): Store {
  const home = path.resolve(options.home ?? C.HOME);
  const opus = options.opus ?? createOpusStub();
  const services = options.services ?? createServiceStub();
  const clock = options.now ?? Date.now;
  const gitTimeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const cache = createFileCache();
  const listeners = new Set<(e: ServerEvent) => void>();
  const branches = new Map<string, { at: number; value: string | null; ttl: number }>();
  const pendingBranches = new Set<string>();
  const sameHome = path.resolve(C.HOME) === home;
  const benchHome = options.benchHome ?? os.homedir();
  const isBench = (root: string): boolean => isBenchRoot(root, benchHome);
  const log =
    options.log ??
    ((line: string): void => {
      try {
        fs.appendFileSync(path.join(home, "web.log"), `${line}\n`);
      } catch {
        /* the log is best effort */
      }
    });
  let lastFailLogAt = -Infinity;
  const slowEnv = Number(process.env.FOREMAN_SLOW_BUILD_MS);
  const slowBuildMs = process.env.FOREMAN_SLOW_BUILD_MS && Number.isFinite(slowEnv) && slowEnv >= 0 ? slowEnv : SLOW_BUILD_MS;
  let lastSlowLogAt = -Infinity;
  // One diff per task at a time: overlapping requests share it.
  const diffsInFlight = new Map<string, Promise<TaskDiff | null>>();
  const statsInFlight = new Map<string, Promise<TaskDiffStat | null>>();

  // A refresh that throws keeps the last snapshot. Say so in web.log, once a
  // minute at most.
  function noteFailure(where: string, error: unknown): void {
    const at = Date.now();
    if (at - lastFailLogAt < FAIL_LOG_EVERY_MS) return;
    lastFailLogAt = at;
    const detail = error instanceof Error ? error.message : String(error);
    try {
      log(`${new Date(at).toISOString()} foreman web server: ${where} failed, keeping the last snapshot: ${detail}`);
    } catch {
      /* the log is best effort */
    }
  }

  // build(), timed. A build slower than slowBuildMs writes one line to
  // web.log (duration, task count, snapshot size), once a minute at most, so a
  // growing ~/.foreman that makes every 3 s refresh heavy shows up there.
  function timedBuild(where: string): BuildState {
    const t0 = performance.now();
    const next = build();
    const ms = performance.now() - t0;
    if (ms > slowBuildMs) {
      const at = Date.now();
      if (at - lastSlowLogAt >= SLOW_LOG_EVERY_MS) {
        lastSlowLogAt = at;
        try {
          const kb = Buffer.byteLength(JSON.stringify(next.snap)) / 1024;
          log(
            `${new Date(at).toISOString()} foreman web server: slow ${where}: snapshot built in ${Math.round(ms)} ms ` +
              `(${next.snap.builders.length} tasks, ${kb.toFixed(1)} KB)`,
          );
        } catch {
          /* the log is best effort */
        }
      }
    }
    return next;
  }

  let debounce: ReturnType<typeof setTimeout> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let watcher: fs.FSWatcher | null = null;
  let unsubscribeOpus: () => void = () => {};
  let unsubscribeServices: () => void = () => {};
  let closed = false;
  let started = false;
  let state: BuildState;

  const taskDir = (id: string): string => path.join(home, "tasks", id);

  function metaOf(id: string): TaskMeta | null {
    const raw = cache.read(path.join(taskDir(id), "meta.json"), "", parseJson);
    if (!isRec(raw)) return null;
    const meta = raw as TaskMeta;
    return { ...meta, id: str(meta.id) || id };
  }

  function taskIds(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(home, "tasks"));
    } catch {
      return [];
    }
    return names
      .filter((name) => !name.startsWith("."))
      .filter((name) => {
        try {
          return fs.statSync(path.join(home, "tasks", name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  }

  // The branch comes from git, and git can hang inside a folder macOS protects
  // until the user allows access. So a build never waits for it: the lookup runs
  // in the background, the project shows with branch null until the answer
  // arrives, and that answer triggers one more refresh. A failure is remembered
  // longer than a success, so a blocked folder is not asked again every 3 s.
  function branchOf(root: string, now: number): string | null {
    const hit = branches.get(root);
    if (hit && now - hit.at < hit.ttl) return hit.value;
    if (!pendingBranches.has(root)) {
      pendingBranches.add(root);
      void resolveBranch(root);
    }
    return hit?.value ?? null;
  }

  async function resolveBranch(root: string): Promise<void> {
    const previous = branches.get(root)?.value ?? null;
    let next: string | null = null;
    let ttl = BRANCH_FAIL_TTL_MS;
    try {
      const result = await gitAsync(root, ["rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: gitTimeoutMs });
      if (result.status === 0) {
        const name = result.stdout.trim();
        next = name && name !== "HEAD" ? name : null;
        ttl = BRANCH_TTL_MS;
      }
    } catch {
      /* the project keeps its null branch, and the failure is cached */
    } finally {
      branches.set(root, { at: clock(), value: next, ttl });
      pendingBranches.delete(root);
      // One refresh is enough to show a branch that was not known before; a
      // repeated answer (or a repeated failure) changes nothing to emit.
      if (next !== previous) schedule();
    }
  }

  function waitingReason(meta: TaskMeta): string | undefined {
    if (meta.state !== "queued") return undefined;
    if (sameHome) {
      try {
        const why: unknown = C.blockedBy(meta);
        if (typeof why === "string" && why) return why;
      } catch {
        /* fall back to the reason core recorded the last time it scheduled */
      }
    }
    return str(meta.waiting) || undefined;
  }

  function questionsOf(id: string, project: ProjectKey, answersDir: string): Question[] {
    const dir = path.join(taskDir(id), "questions");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const questions: Question[] = [];
    for (const name of names) {
      const raw = cache.read(path.join(dir, name), "", parseJson);
      if (!isRec(raw)) continue;
      const q = raw as QuestionFile;
      const questionId = name.replace(/\.json$/, "");
      const question: Question = {
        id: questionId,
        task: id,
        project,
        text: str(q.question),
        options: strArray(q.options),
        askedAt: parseTime(q.t) ?? 0,
      };
      if (q.my_default) question.builderDefault = q.my_default;
      const answered = cache.read(path.join(answersDir, name), "", parseJson);
      if (isRec(answered)) {
        const a = answered as AnswerFile;
        question.answer = {
          text: str(a.text),
          by: str(a.by).toUpperCase() === "USER" ? "you" : "opus",
          at: parseTime(a.t) ?? 0,
        };
      }
      questions.push(question);
    }
    return questions.sort((a, b) => a.askedAt - b.askedAt || a.id.localeCompare(b.id));
  }

  function build(): BuildState {
    const now = clock();
    const ids = taskIds();
    const metas = new Map<string, TaskMeta>();
    const projectOf = new Map<string, ProjectKey>();

    for (const id of ids) {
      const meta = metaOf(id);
      if (!meta) continue;
      metas.set(id, meta);
      const root = str(meta.project);
      if (root) projectOf.set(id, C.projectKey(root));
    }

    // Parsing the log depends on which task belongs to which project.
    const projectSig = [...projectOf.entries()].map(([id, key]) => `${id}:${key}`).join(",");

    const parses = new Map<string, OpencodeParse>();
    const questions = new Map<string, Question[]>();
    const doneFiles = new Map<string, DoneFile>();
    // One bad task file is skipped; it must not take the whole snapshot down.
    const skip = (id: string): void => {
      metas.delete(id);
      parses.delete(id);
      questions.delete(id);
      doneFiles.delete(id);
    };
    for (const [id, meta] of [...metas]) {
      try {
        const project = projectOf.get(id) ?? "";
        const eventsFile = path.join(taskDir(id), "events.jsonl");
        const cwd = str(meta.cwd);
        const parsed = cache.read(eventsFile, `${project}\n${cwd}`, (text) =>
          parseOpencode(text, { task: id, project, cwd }),
        );
        parses.set(id, parsed ?? emptyParse());

        questions.set(id, questionsOf(id, project, path.join(taskDir(id), "answers")));

        const doneRaw = cache.read(path.join(taskDir(id), "done.json"), "", parseJson);
        if (isRec(doneRaw)) doneFiles.set(id, doneRaw as DoneFile);
      } catch {
        skip(id);
      }
    }

    // The log's actions, and the same actions by task, made once per parse.
    const parsedLog = cache.read(path.join(home, "log.jsonl"), projectSig, (text) => {
      const list = parseForemanLog(text, (task) => projectOf.get(task) ?? null, (root) => C.projectKey(root));
      const byTask = new Map<string, Action[]>();
      for (const action of list) {
        if (!action.task) continue;
        const own = byTask.get(action.task);
        if (own) own.push(action);
        else byTask.set(action.task, [action]);
      }
      return { list, byTask };
    });
    const logActions = parsedLog?.list ?? [];
    const logByTask = parsedLog?.byTask ?? new Map<string, Action[]>();

    const builders: Builder[] = [];
    const serviceBuilders: ServiceBuilder[] = [];
    const builderOf = (id: string, meta: TaskMeta): { builder: Builder; service: ServiceBuilder } => {
      const parsed = parses.get(id) ?? emptyParse();
      const project = projectOf.get(id) ?? "";
      const ownLog = logByTask.get(id) ?? [];
      const own = [...parsed.actions, ...ownLog].sort((a, b) => a.at - b.at);

      const taskQuestions = questions.get(id) ?? [];
      const open = taskQuestions.filter((q) => !q.answer);
      const lastActivityAt = own.length ? own[own.length - 1].at : undefined;
      const current = taskState(meta.state);
      const speed = speedOf(parsed, now);
      const done = doneFiles.get(id);
      const doneArtifacts = done ? strArray(done.artifacts) : [];

      const builder: Builder = {
        id,
        project,
        title: str(meta.title) || id,
        mode: meta.mode === "scout" ? "scout" : "build",
        state: current,
        stalled: isStalled(meta, parsed.lastAt),
        dependsOn: strArray(meta.depends_on),
        files: strArray(meta.files),
        createdAt: parseTime(meta.created) ?? 0,
        tokens: { ...parsed.tokens },
        costUsd: parsed.costUsd,
        apiCostUsd: apiCostOf(parsed.tokens),
        speed: {
          avgTokPerSec: speed.avgTokPerSec,
          recentTokPerSec: current === "running" ? speed.recentTokPerSec : null,
        },
        recent: own.slice(-3),
        live: null,
        artifacts: doneArtifacts.map((p) => path.resolve(str(meta.cwd) || home, p)),
      };

      const waiting = waitingReason(meta);
      if (waiting) builder.waitingReason = waiting;
      if (meta.route === "go" || meta.route === "deepseek" || meta.route === "ember") builder.route = meta.route;
      // The effort the run really used is the model's #variant (foreman caps max to high);
      // before the first run, the effort the planner asked for.
      const effort = (str(meta.model).split("#")[1] || str(meta.effort)).trim();
      if (/^[a-z]{2,10}$/.test(effort)) builder.effort = effort;
      if (str(meta.plan_step)) builder.planStep = str(meta.plan_step);
      const session = str(meta.session);
      const worktree = str(meta.cwd) || undefined;
      const service: ServiceBuilder = session ? { session, state: current, cwd: worktree } : { state: current };
      if (session) {
        if (current === "running") {
          try {
            const live = services.live(session);
            if (live) builder.live = live;
          } catch {
            /* a service hiccup must not hide the builder */
          }
        }
        try {
          const context = services.context(session);
          if (context) builder.context = context;
        } catch {
          /* a service hiccup must not hide the builder */
        }
      }
      if (str(meta.branch) && str(meta.cwd)) {
        builder.branch = str(meta.branch);
        builder.worktree = str(meta.cwd);
      }

      const startedAt = parseTime(meta.started) ?? parseTime(meta.runStarted);
      if (startedAt !== null) builder.startedAt = startedAt;
      if (lastActivityAt !== undefined) builder.lastActivityAt = lastActivityAt;
      if (open.length) builder.openQuestion = open[0];
      if (done) {
        if (str(done.summary)) builder.summary = str(done.summary);
        if (str(done.risks)) builder.risks = str(done.risks);
      }
      const endedAt = parseTime(done?.t) ?? (TERMINAL_STATES.has(current) ? lastActivityAt ?? null : null);
      if (endedAt !== null) builder.endedAt = endedAt;
      return { builder, service };
    };
    for (const [id, meta] of [...metas]) {
      try {
        const { builder, service } = builderOf(id, meta);
        builders.push(builder);
        serviceBuilders.push(service);
      } catch {
        skip(id);
      }
    }
    builders.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

    // Bench runs are hidden from every project list, builder list, plan,
    // question and action the client sees. They stay in serviceBuilders (a
    // running bench builder must keep the OpenCode service up) and in the
    // today/month spend totals (that money was really spent).
    const benchKeys = new Set<ProjectKey>();
    for (const meta of metas.values()) {
      const root = str(meta.project);
      if (root && isBench(root)) benchKeys.add(C.projectKey(root));
    }
    const shownBuilders = builders.filter((builder) => !benchKeys.has(builder.project));

    // Plans, then the projects they and the tasks point at.
    const plans: Plan[] = [];
    const planRoots: string[] = [];
    let planFiles: string[] = [];
    const planDir = path.join(home, "plans");
    try {
      planFiles = fs.readdirSync(planDir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      planFiles = [];
    }
    for (const name of planFiles) {
      const raw = cache.read(path.join(planDir, name), "", parseJson);
      if (!isRec(raw)) continue;
      const plan = raw as PlanFile;
      const root = str(plan.project);
      if (!root || isBench(root)) continue;
      planRoots.push(root);
      plans.push({
        project: C.projectKey(root),
        goal: str(plan.goal),
        steps: planSteps(plan.steps),
        updatedAt: parseTime(plan.updated) ?? 0,
      });
    }
    plans.sort((a, b) => a.project.localeCompare(b.project));

    const registered = readProjects(home).filter((entry) => !isBench(entry.root));
    const registeredKeys = new Set(registered.map((entry) => C.projectKey(entry.root)));
    const roots = new Set<string>(planRoots);
    for (const meta of metas.values()) {
      const root = str(meta.project);
      if (root && !isBench(root)) roots.add(root);
    }
    for (const entry of registered) roots.add(entry.root);

    const projects: Project[] = [];
    for (const root of [...roots].sort()) {
      const key = C.projectKey(root);
      const own = shownBuilders.filter((b) => b.project === key);
      let lastActivityAt: number | null = null;
      for (const builder of own) {
        if (builder.lastActivityAt !== undefined && (lastActivityAt === null || builder.lastActivityAt > lastActivityAt)) {
          lastActivityAt = builder.lastActivityAt;
        }
      }
      projects.push({
        key,
        root,
        name: path.basename(root),
        branch: branchOf(root, now),
        registered: registeredKeys.has(key),
        active: own.some((b) => b.state === "running" || b.state === "starting" || b.state === "queued"),
        lastActivityAt,
      });
    }
    projects.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));

    // A live Opus process also makes a project active, even with no builders.
    let opusStates: OpusState[] = [];
    try {
      opusStates = opus.states(projects.map((p) => p.key));
    } catch {
      opusStates = [];
    }
    for (const project of projects) {
      if (!project.active && opusStates.some((state) => state.project === project.key && state.processAlive)) {
        project.active = true;
      }
    }

    const openQuestions: Question[] = [];
    for (const list of questions.values()) {
      for (const question of list) if (!question.answer && !benchKeys.has(question.project)) openQuestions.push(question);
    }
    openQuestions.sort((a, b) => a.askedAt - b.askedAt || a.id.localeCompare(b.id));

    // Usage. "Today" and "month" count each step on the day it finished, not
    // the day the task was created, so a task that runs past midnight splits
    // correctly. byProject stays all-time. Speeds are generation speeds: the
    // tokens a step generated over the time the model spent generating them
    // (see speedOf in parse/opencode.ts); a step with no measurable generation
    // time adds neither.
    const day = localDay(now) ?? "";
    const month = day.slice(0, 7);
    const today = zeroBuilderBucket();
    const thisMonth = zeroBuilderBucket();
    const byProject: Record<ProjectKey, UsageBucket> = {};
    for (const project of projects) byProject[project.key] = zeroBuilderBucket();
    let todayGenerated = 0;
    let todayGenMs = 0;
    for (const [id] of metas) {
      const parsed = parses.get(id) ?? emptyParse();
      const key = projectOf.get(id) ?? "";
      if (key && !benchKeys.has(key)) {
        byProject[key] ??= zeroBuilderBucket();
        addBucket(byProject[key], parsed.tokens, parsed.costUsd);
      }
      for (const step of parsed.steps) {
        // A step with a time that is not a real date counts in no day.
        const stepDay = localDay(step.at);
        if (stepDay === null || !day) continue;
        if (stepDay === day) {
          addBucket(today, step.tokens, step.costUsd);
          if (step.genMs > 0) {
            todayGenerated += step.tokens.output + step.tokens.reasoning;
            todayGenMs += step.genMs;
          }
        }
        if (stepDay.slice(0, 7) === month) addBucket(thisMonth, step.tokens, step.costUsd);
      }
    }
    let aggregateTokPerSec = 0;
    for (const builder of shownBuilders) {
      if (builder.state === "running" && builder.speed.recentTokPerSec) aggregateTokPerSec += builder.speed.recentTokPerSec;
    }

    let permissions: PermissionRequest[] = [];
    let opusUsage: Usage["opus"];
    try {
      permissions = opus.permissions();
    } catch {
      permissions = [];
    }
    try {
      opusUsage = opus.usage();
    } catch {
      opusUsage = zeroOpusUsage();
    }

    let opencodeGo: Usage["opencodeGo"] = null;
    try {
      opencodeGo = services.usage();
    } catch {
      opencodeGo = null;
    }

    const usage: Usage = {
      opencodeGo,
      builders: {
        today,
        month: thisMonth,
        byProject,
        aggregateTokPerSec,
        avgTokPerSec: todayGenMs >= 1000 ? todayGenerated / (todayGenMs / 1000) : null,
      },
      opus: opusUsage,
    };

    const actions = [...logActions, ...[...parses.values()].flatMap((p) => p.actions)]
      .filter((action) => !benchKeys.has(action.project))
      .sort((a, b) => a.at - b.at);

    const snap: Snapshot = {
      at: now,
      services: serviceStateNow(),
      projects,
      plans,
      builders: shownBuilders,
      questions: openQuestions,
      permissions,
      opus: opusStates,
      usage,
    };

    return {
      snap,
      actions,
      builders: new Map(shownBuilders.map((b) => [b.id, b])),
      questions,
      actionIds: new Set(actions.map((a) => a.id)),
      serviceBuilders,
    };
  }

  function serviceStateNow(): Snapshot["services"] {
    try {
      return services.state();
    } catch {
      return {
        opencode: { state: "unknown", startedByForeman: false, idleSince: null, stopsAt: null },
        idleMinutes: 60,
      };
    }
  }

  function emptyState(): BuildState {
    return {
      snap: {
        at: clock(),
        services: serviceStateNow(),
        projects: [],
        plans: [],
        builders: [],
        questions: [],
        permissions: [],
        opus: [],
        usage: {
          opencodeGo: null,
          builders: {
            today: zeroBuilderBucket(),
            month: zeroBuilderBucket(),
            byProject: {},
            aggregateTokPerSec: 0,
            avgTokPerSec: null,
          },
          opus: zeroOpusUsage(),
        },
      },
      actions: [],
      builders: new Map(),
      questions: new Map(),
      actionIds: new Set(),
      serviceBuilders: [],
    };
  }

  // Only what changed since the previous pass. Actions are announced once,
  // when their id first appears; the builder event that carries them in
  // `recent` is the live update for a changing tool call.
  function changed(prev: BuildState, next: BuildState): ServerEvent[] {
    const events: ServerEvent[] = [];

    // There is no event for a removed project, builder or plan. When one goes,
    // send the whole snapshot (the client replaces its state with it), then
    // the new actions, which the snapshot does not carry.
    const gone = <T>(before: T[], after: T[], keyOf: (item: T) => string): boolean => {
      const kept = new Set(after.map(keyOf));
      return before.some((item) => !kept.has(keyOf(item)));
    };
    if (
      gone(prev.snap.projects, next.snap.projects, (p) => p.key) ||
      gone(prev.snap.builders, next.snap.builders, (b) => b.id) ||
      gone(prev.snap.plans, next.snap.plans, (p) => p.project)
    ) {
      events.push({ type: "snapshot", data: next.snap });
      for (const action of next.actions) {
        if (!prev.actionIds.has(action.id)) events.push({ type: "action", data: action });
      }
      return events;
    }

    const prevProjects = new Map(prev.snap.projects.map((p) => [p.key, p]));
    for (const project of next.snap.projects) {
      const before = prevProjects.get(project.key);
      if (!before || JSON.stringify(before) !== JSON.stringify(project)) events.push({ type: "project", data: project });
    }

    const prevPlans = new Map(prev.snap.plans.map((p) => [p.project, p]));
    for (const plan of next.snap.plans) {
      const before = prevPlans.get(plan.project);
      if (!before || JSON.stringify(before) !== JSON.stringify(plan)) events.push({ type: "plan", data: plan });
    }

    const prevBuilders = new Map(prev.snap.builders.map((b) => [b.id, b]));
    for (const builder of next.snap.builders) {
      const before = prevBuilders.get(builder.id);
      if (!before || JSON.stringify(before) !== JSON.stringify(builder)) events.push({ type: "builder", data: builder });
    }

    for (const action of next.actions) {
      if (!prev.actionIds.has(action.id)) events.push({ type: "action", data: action });
    }

    const prevQuestions = new Map(prev.snap.questions.map((q) => [q.id, q]));
    for (const question of next.snap.questions) {
      if (!prevQuestions.has(question.id)) events.push({ type: "question", data: question });
    }
    const nextQuestionIds = new Set(next.snap.questions.map((q) => q.id));
    for (const question of prev.snap.questions) {
      if (!nextQuestionIds.has(question.id)) events.push({ type: "question_resolved", id: question.id, task: question.task });
    }

    if (JSON.stringify(prev.snap.usage) !== JSON.stringify(next.snap.usage)) {
      events.push({ type: "usage", data: next.snap.usage });
    }

    if (JSON.stringify(prev.snap.services) !== JSON.stringify(next.snap.services)) {
      events.push({ type: "services", data: next.snap.services });
    }

    return events;
  }

  function emit(events: ServerEvent[]): void {
    if (!events.length || closed) return;
    for (const listener of [...listeners]) {
      try {
        for (const event of events) listener(event);
      } catch {
        /* one broken subscriber must not stop the others */
      }
    }
  }

  function refresh(): void {
    if (closed) return;
    const previous = state;
    let next: BuildState;
    try {
      next = timedBuild("refresh");
    } catch (error) {
      noteFailure("refresh", error);
      return;
    }
    state = next;
    emit(changed(previous, next));
    try {
      services.notifyBuilders(next.serviceBuilders);
    } catch {
      /* the service manager must never break a refresh */
    }
  }

  function schedule(): void {
    if (closed || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      refresh();
    }, 250);
    debounce.unref?.();
  }

  function start(): void {
    if (started || closed) return;
    started = true;
    // A failed first build keeps the empty state; the timer tries again.
    try {
      state = timedBuild("first load");
    } catch (error) {
      noteFailure("first load", error);
    }
    try {
      unsubscribeOpus = opus.subscribe((event) => emit([event]));
    } catch {
      unsubscribeOpus = () => {};
    }
    try {
      unsubscribeServices = services.subscribe(() => refresh());
    } catch {
      unsubscribeServices = () => {};
    }
    try {
      services.notifyBuilders(state.serviceBuilders);
    } catch {
      /* the first snapshot still renders without the service */
    }

    if (options.watch !== false) {
      try {
        // The server's own writes (its log, uploads, Opus files) are not
        // foreman state; reacting to them would refresh in a loop.
        watcher = fs.watch(home, { recursive: true }, (_event, name) => {
          if (!isOwnFile(name)) schedule();
        });
        watcher.on("error", () => {});
        watcher.unref?.();
      } catch {
        watcher = null;
      }
      timer = setInterval(() => refresh(), 3000);
      timer.unref?.();
    }
  }

  // A diff text cut to DIFF_MAX at a line end.
  function capped(raw: string): { text: string; truncated: boolean } {
    if (raw.length <= DIFF_MAX) return { text: raw, truncated: false };
    const cut = raw.lastIndexOf("\n", DIFF_MAX);
    return { text: raw.slice(0, cut > 0 ? cut : DIFF_MAX), truncated: true };
  }

  // Every untracked, not-ignored file of a worktree as an added file. At most
  // UNTRACKED_MAX files; a file over UNTRACKED_FILE_MAX is left out; a binary
  // file is listed without running git; the rest run UNTRACKED_CONCURRENCY at
  // a time. `used` is the diff size already spent on the tracked side.
  async function untrackedDiffs(worktree: string, used: number): Promise<{ files: FileDiff[]; truncated: boolean }> {
    const listed = await gitReadRaw(worktree, ["ls-files", "--others", "--exclude-standard", "-z"], gitTimeoutMs);
    const all = listed.status === 0 ? listed.out.split("\0").filter(Boolean) : [];
    let truncated = all.length > UNTRACKED_MAX;
    const list = all.slice(0, UNTRACKED_MAX);
    const results: (FileDiff[] | null)[] = list.map(() => null);
    const sizes: number[] = list.map(() => 0);
    let size = used;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < list.length && size < DIFF_MAX) {
        const index = next++;
        const file = list[index];
        const kind = untrackedKind(path.join(worktree, file));
        if (kind === "skip") {
          truncated = true;
          continue;
        }
        if (kind === "binary") {
          results[index] = [{ path: file, status: "added", additions: 0, deletions: 0, binary: true, hunks: [] }];
          continue;
        }
        // --no-index exits 1 when the files differ, which is the normal
        // case; anything else is a file git could not read.
        const one = await gitReadRaw(worktree, ["diff", "--no-index", "--", DEV_NULL, file], gitTimeoutMs);
        if (one.status !== 0 && one.status !== 1) {
          truncated = true;
          continue;
        }
        if (one.out) {
          results[index] = parseUnifiedDiff(one.out);
          sizes[index] = one.out.length;
          size += one.out.length;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(UNTRACKED_CONCURRENCY, list.length) }, () => worker()));
    if (next < list.length) truncated = true;

    // In list order, and never past DIFF_MAX in all.
    const files: FileDiff[] = [];
    let total = used;
    for (let index = 0; index < list.length; index++) {
      const result = results[index];
      if (!result) continue;
      if (total >= DIFF_MAX) {
        truncated = true;
        break;
      }
      files.push(...result);
      total += sizes[index];
    }
    return { files, truncated };
  }

  // The same ranges as computeDiff, but only the line counts: one
  // `git diff --numstat`, and each untracked text file counted by its lines
  // (no git per file, no diff text). The Diffs pane's list needs nothing more.
  async function computeDiffStat(taskId: string): Promise<TaskDiffStat | null> {
    const meta = metaOf(taskId);
    if (!meta) return null;
    const out: TaskDiffStat = { task: taskId, added: 0, deleted: 0, truncated: false };
    const add = (numstat: string): void => {
      for (const line of numstat.split("\n")) {
        const [a, d] = line.split("\t");
        // A binary file shows "-\t-": no lines.
        if (/^\d+$/.test(a ?? "")) out.added += Number(a);
        if (/^\d+$/.test(d ?? "")) out.deleted += Number(d);
      }
    };
    const project = str(meta.project);
    const branch = str(meta.branch);
    const base = str(meta.base);
    const mergeCommit = str(meta.mergeCommit);
    const current = taskState(meta.state);
    if (project && current === "merged" && mergeCommit) {
      const merged = await gitReadRaw(project, ["diff", "--numstat", `${mergeCommit}^1..${mergeCommit}`], gitTimeoutMs);
      if (merged.status === 0) {
        add(merged.out);
        return out;
      }
    }
    const worktree = str(meta.cwd);
    const ownWorktree = worktree !== "" && (project === "" || path.resolve(worktree) !== path.resolve(project));
    if (base && branch && ownWorktree && current !== "merged" && current !== "discarded" && isDirectory(worktree)) {
      const tracked = await gitReadRaw(worktree, ["diff", "--numstat", base], gitTimeoutMs);
      if (tracked.status === 0) {
        add(tracked.out);
        const listed = await gitReadRaw(worktree, ["ls-files", "--others", "--exclude-standard", "-z"], gitTimeoutMs);
        const all = listed.status === 0 ? listed.out.split("\0").filter(Boolean) : [];
        if (all.length > UNTRACKED_MAX) out.truncated = true;
        for (const file of all.slice(0, UNTRACKED_MAX)) {
          const full = path.join(worktree, file);
          const kind = untrackedKind(full);
          if (kind === "skip") {
            out.truncated = true;
            continue;
          }
          if (kind === "binary") continue;
          try {
            // git shows a symlink as one line, its target; never read through it.
            if (fs.lstatSync(full).isSymbolicLink()) {
              out.added += 1;
              continue;
            }
            const text = fs.readFileSync(full, "utf8");
            if (text.length > 0) out.added += text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
          } catch {
            out.truncated = true; // a symlink to nowhere, a file gone meanwhile
          }
        }
        return out;
      }
    }
    if (!project || !branch || !base) return out;
    const committed = await gitReadRaw(project, ["diff", "--numstat", `${base}..${branch}`], gitTimeoutMs);
    if (committed.status === 0) {
      add(committed.out);
      return out;
    }
    const reached = await gitReadRaw(project, ["diff", "--numstat", `${base}...HEAD`], gitTimeoutMs);
    if (reached.status === 0) add(reached.out);
    return out;
  }

  async function computeDiff(taskId: string): Promise<TaskDiff | null> {
    const meta = metaOf(taskId);
    if (!meta) return null;
    const empty: TaskDiff = { task: taskId, files: [], truncated: false };
    const project = str(meta.project);
    const branch = str(meta.branch);
    const base = str(meta.base);
    const mergeCommit = str(meta.mergeCommit);
    const current = taskState(meta.state);
    const finish = (raw: string): TaskDiff => {
      const { text, truncated } = capped(raw);
      return { task: taskId, files: parseUnifiedDiff(text), truncated };
    };
    // A merged task has no branch left to diff; its merge commit is the task.
    // ^1 is the first parent, so both a --no-ff merge and a squash merge give
    // exactly the task's change.
    if (project && current === "merged" && mergeCommit) {
      const merged = await gitReadRaw(project, ["diff", `${mergeCommit}^1..${mergeCommit}`], gitTimeoutMs);
      if (merged.status === 0) return finish(merged.out);
      /* the commit is gone; fall back to the worktree or branch diff below */
    }
    // A live worktree is the task: its tracked changes against the base
    // commit (committed or not) plus every untracked, not-ignored file. This
    // path only reads, so a refresh of the Diffs pane cannot commit for a
    // running builder or touch its index. A scout runs in the project itself
    // and has no branch, so it keeps the empty diff it had before.
    const worktree = str(meta.cwd);
    const ownWorktree = worktree !== "" && (project === "" || path.resolve(worktree) !== path.resolve(project));
    if (base && branch && ownWorktree && current !== "merged" && current !== "discarded" && isDirectory(worktree)) {
      const tracked = await gitReadRaw(worktree, ["diff", base], gitTimeoutMs);
      if (tracked.status === 0) {
        const head = capped(tracked.out);
        const files = parseUnifiedDiff(head.text);
        if (head.truncated) return { task: taskId, files, truncated: true };
        const rest = await untrackedDiffs(worktree, head.text.length);
        return { task: taskId, files: [...files, ...rest.files], truncated: rest.truncated };
      }
    }
    if (!project || !branch || !base) return empty;
    // No worktree left (a merged or removed one): the branch still holds the
    // committed work. base...HEAD is the old fallback for a deleted branch.
    const committed = await gitReadRaw(project, ["diff", `${base}..${branch}`], gitTimeoutMs);
    if (committed.status === 0) return finish(committed.out);
    const reached = await gitReadRaw(project, ["diff", `${base}...HEAD`], gitTimeoutMs);
    return reached.status === 0 ? finish(reached.out) : empty;
  }

  state = emptyState();
  if (options.start !== false) start();

  return {
    home,

    snapshot(): Snapshot {
      return state.snap;
    },

    detail(taskId: string): TaskDetail | null {
      const builder = state.builders.get(taskId);
      if (!builder) return null;
      let spec = "";
      try {
        spec = fs.readFileSync(path.join(taskDir(taskId), "spec.md"), "utf8");
      } catch {
        spec = "";
      }
      const questions = (state.questions.get(taskId) ?? []).slice();
      const actions = state.actions.filter((a) => a.task === taskId);
      return { builder, spec, questions, actions };
    },

    actions(query: ActionQuery = {}): Action[] {
      let list = state.actions;
      if (query.project) list = list.filter((a) => a.project === query.project);
      if (query.task) list = list.filter((a) => a.task === query.task);
      if (query.actor) list = list.filter((a) => a.actor === query.actor);
      if (query.kind) list = list.filter((a) => a.kind === query.kind);
      const before = query.before;
      if (typeof before === "number" && Number.isFinite(before)) list = list.filter((a) => a.at < before);
      const wanted = Math.trunc(query.limit ?? 200);
      const limit = Math.min(Math.max(Number.isFinite(wanted) ? wanted : 200, 1), 1000);
      return list.slice(Math.max(0, list.length - limit));
    },

    taskDiff(taskId: string): Promise<TaskDiff | null> {
      // Overlapping requests for one task share the git work already running.
      const running = diffsInFlight.get(taskId);
      if (running) return running;
      const promise = computeDiff(taskId).finally(() => {
        diffsInFlight.delete(taskId);
      });
      diffsInFlight.set(taskId, promise);
      return promise;
    },

    taskDiffStat(taskId: string): Promise<TaskDiffStat | null> {
      const running = statsInFlight.get(taskId);
      if (running) return running;
      const promise = computeDiffStat(taskId).finally(() => {
        statsInFlight.delete(taskId);
      });
      statsInFlight.set(taskId, promise);
      return promise;
    },

    refresh,

    start,

    subscribe(fn: (e: ServerEvent) => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    close(): void {
      closed = true;
      if (debounce) {
        clearTimeout(debounce);
        debounce = null;
      }
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      try {
        watcher?.close();
      } catch {
        /* already gone */
      }
      watcher = null;
      try {
        unsubscribeOpus();
      } catch {
        /* provider already gone */
      }
      try {
        unsubscribeServices();
      } catch {
        /* service manager already gone */
      }
      listeners.clear();
      cache.clear();
    },
  };
}
