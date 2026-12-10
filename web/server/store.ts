// The dashboard's view of foreman state: one Snapshot built from ~/.foreman,
// plus the action history, live change events and the task diff.
//
// The store is the only reader of foreman files. It reads them through
// src/core.js (never a copy of its logic), caches every parse by file size and
// mtime so an unchanged refresh is almost free, and compares each new
// snapshot with the previous one to emit only what changed.
import fs from "node:fs";
import path from "node:path";
import * as C from "../../src/core.js";
import type {
  Action,
  Builder,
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

function taskState(raw: string | undefined): TaskState {
  return raw && TASK_STATES.has(raw) ? (raw as TaskState) : "queued";
}

// Git for reading only, with a deadline and a kill (see git.ts): a blocked
// folder must not hang the dashboard. Status is returned instead of thrown
// because `git diff --no-index` exits 1 when the files differ, which is
// success here.
async function gitRead(cwd: string, args: string[], timeoutMs: number): Promise<{ status: number; out: string }> {
  const result = await gitAsync(cwd, args, { timeoutMs });
  return { status: result.status, out: result.stdout.trim() };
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
      if (meta.project) projectOf.set(id, C.projectKey(meta.project));
    }

    // Parsing the log depends on which task belongs to which project.
    const projectSig = [...projectOf.entries()].map(([id, key]) => `${id}:${key}`).join(",");

    const parses = new Map<string, OpencodeParse>();
    const questions = new Map<string, Question[]>();
    const doneFiles = new Map<string, DoneFile>();
    for (const [id, meta] of metas) {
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
    }

    const logActions =
      cache.read(
        path.join(home, "log.jsonl"),
        projectSig,
        (text) => parseForemanLog(text, (task) => projectOf.get(task) ?? null, (root) => C.projectKey(root)),
      ) ?? [];

    const builders: Builder[] = [];
    const serviceBuilders: ServiceBuilder[] = [];
    for (const [id, meta] of metas) {
      const parsed = parses.get(id) ?? emptyParse();
      const project = projectOf.get(id) ?? "";
      const ownLog = logActions.filter((a) => a.task === id);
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
      if (str(meta.plan_step)) builder.planStep = str(meta.plan_step);
      const session = str(meta.session);
      const worktree = str(meta.cwd) || undefined;
      serviceBuilders.push(session ? { session, state: current, cwd: worktree } : { state: current });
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
      builders.push(builder);
    }
    builders.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

    // Bench runs are hidden from every project list, builder list, plan,
    // question and action the client sees. They stay in serviceBuilders (a
    // running bench builder must keep the OpenCode service up) and in the
    // today/month spend totals (that money was really spent).
    const benchKeys = new Set<ProjectKey>();
    for (const meta of metas.values()) {
      if (meta.project && isBenchRoot(meta.project)) benchKeys.add(C.projectKey(meta.project));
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
      if (!root || isBenchRoot(root)) continue;
      planRoots.push(root);
      plans.push({
        project: C.projectKey(root),
        goal: str(plan.goal),
        steps: planSteps(plan.steps),
        updatedAt: parseTime(plan.updated) ?? 0,
      });
    }
    plans.sort((a, b) => a.project.localeCompare(b.project));

    const registered = readProjects(home).filter((entry) => !isBenchRoot(entry.root));
    const registeredKeys = new Set(registered.map((entry) => C.projectKey(entry.root)));
    const roots = new Set<string>(planRoots);
    for (const meta of metas.values()) if (meta.project && !isBenchRoot(meta.project)) roots.add(meta.project);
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
    const day = new Date(now).toISOString().slice(0, 10);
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
        const stepDay = new Date(step.at).toISOString().slice(0, 10);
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
    const next = build();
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
    state = build();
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
        watcher = fs.watch(home, { recursive: true }, () => schedule());
        watcher.on("error", () => {});
        watcher.unref?.();
      } catch {
        watcher = null;
      }
      timer = setInterval(() => refresh(), 3000);
      timer.unref?.();
    }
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

    async taskDiff(taskId: string): Promise<TaskDiff | null> {
      const meta = metaOf(taskId);
      if (!meta) return null;
      const empty: TaskDiff = { task: taskId, files: [], truncated: false };
      const project = str(meta.project);
      const branch = str(meta.branch);
      const base = str(meta.base);
      const mergeCommit = str(meta.mergeCommit);
      const state = taskState(meta.state);
      const finish = (raw: string, forcedTruncated = false): TaskDiff => {
        let truncated = forcedTruncated;
        let text = raw;
        if (text.length > DIFF_MAX) {
          truncated = true;
          const cut = text.lastIndexOf("\n", DIFF_MAX);
          text = text.slice(0, cut > 0 ? cut : DIFF_MAX);
        }
        return { task: taskId, files: parseUnifiedDiff(text), truncated };
      };
      // A merged task has no branch left to diff; its merge commit is the task.
      // ^1 is the first parent, so both a --no-ff merge and a squash merge give
      // exactly the task's change.
      if (project && state === "merged" && mergeCommit) {
        const merged = await gitRead(project, ["diff", `${mergeCommit}^1..${mergeCommit}`], gitTimeoutMs);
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
      if (base && branch && ownWorktree && state !== "merged" && state !== "discarded" && isDirectory(worktree)) {
        const tracked = await gitRead(worktree, ["diff", base], gitTimeoutMs);
        if (tracked.status === 0) {
          const parts = tracked.out ? [tracked.out] : [];
          let size = tracked.out.length;
          let truncated = false;
          const listed = await gitRead(worktree, ["ls-files", "--others", "--exclude-standard", "-z"], gitTimeoutMs);
          const untracked = listed.status === 0 ? listed.out.split("\0").filter(Boolean) : [];
          for (const file of untracked) {
            if (size >= DIFF_MAX) {
              truncated = true;
              break;
            }
            // --no-index exits 1 when the files differ, which is the normal
            // case; anything else is a file too big to read.
            const one = await gitRead(worktree, ["diff", "--no-index", "--", DEV_NULL, file], gitTimeoutMs);
            if (one.status !== 0 && one.status !== 1) {
              truncated = true;
              continue;
            }
            if (one.out) {
              parts.push(one.out);
              size += one.out.length + 1;
            }
          }
          return finish(parts.join("\n"), truncated);
        }
      }
      if (!project || !branch || !base) return empty;
      // No worktree left (a merged or removed one): the branch still holds the
      // committed work. base...HEAD is the old fallback for a deleted branch.
      const committed = await gitRead(project, ["diff", `${base}..${branch}`], gitTimeoutMs);
      if (committed.status === 0) return finish(committed.out);
      const reached = await gitRead(project, ["diff", `${base}...HEAD`], gitTimeoutMs);
      return reached.status === 0 ? finish(reached.out) : empty;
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
