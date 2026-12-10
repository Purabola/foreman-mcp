// The contract between the foreman web server and the browser app.
// Every pane renders these types. Nothing in the app reads raw OpenCode,
// Claude Code or ~/.foreman data directly: the server turns it into these.
//
// Rules: erasable TypeScript only (no enums, no namespaces, no parameter
// properties), because the server runs .ts files directly on Node 26.
// Times are epoch milliseconds. Money is US dollars.

// ── actions: one row in any timeline ──

export type Actor = "you" | "opus" | "foreman" | `builder:${string}`;

export type ActionKind =
  // tool work (builders and Opus)
  | "command"    // shell command; title = the command, output = tail of stdout/stderr
  | "read"       // title = path
  | "edit"       // title = path; output = short +/- summary
  | "write"      // title = path
  | "search"     // grep / glob / list; title = pattern
  | "web"        // web search or fetch; title = query or URL
  | "tool"       // any other tool; title = tool name + short input
  // conversation between agents and you
  | "spec"       // Opus -> builder: a new task
  | "question"   // builder -> Opus (or you): ask_architect
  | "answer"     // Opus or you -> builder
  | "reply"      // follow-up instruction to a builder
  | "note"       // steer message to a running builder
  | "progress"   // builder's one-line progress report
  | "done"       // builder finished; output = summary
  | "review"     // Opus reads a result or diff
  | "merge"
  | "discard"
  | "stop"
  | "message"    // you <-> Opus chat text
  | "text"       // an agent's plain prose between tool calls
  | "thinking"   // reasoning summary, shown dimmed and collapsed
  | "permission" // Opus asked to use a tool; see PermissionRequest
  | "error";

export type ActionStatus = "running" | "ok" | "error" | "waiting";

export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Action {
  id: string;               // stable across snapshots (source id, or source file + line)
  at: number;
  project: string;          // ProjectKey
  actor: Actor;
  target?: Actor;           // who it was sent to, for conversation kinds
  task?: string;            // task id this belongs to, if any
  kind: ActionKind;
  title: string;            // one line, plain text
  output?: string;          // may be long; the UI clips it
  status: ActionStatus;
  durationMs?: number;
  tokens?: Tokens;
}

// ── projects ──

export type ProjectKey = string; // 12 hex chars, from core.projectKey(root)

export interface Project {
  key: ProjectKey;
  root: string;             // absolute path of the main checkout
  name: string;             // basename of root
  branch: string | null;    // checked-out branch of the main checkout
  lastActivityAt: number | null;
  registered: boolean;      // added through "Add project" (kept even with no tasks)
  active: boolean;          // has running/starting/queued builders, or a live Opus process
}

// ── plan ──

export type PlanStepStatus = "todo" | "doing" | "done" | "blocked" | "dropped";

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  note?: string;
}

export interface Plan {
  project: ProjectKey;
  goal: string;
  steps: PlanStep[];
  updatedAt: number;
}

// ── builders (one foreman task each) ──

export type TaskState =
  | "queued" | "starting" | "running" | "reviewing" | "done" | "merged"
  | "discarded" | "stopped" | "failed";   // reviewing: a visual task in its Flash critic loop

export interface Question {
  id: string;
  task: string;
  project: ProjectKey;
  text: string;
  options: string[];
  builderDefault?: string;  // what the builder will do if nobody answers
  askedAt: number;
  answer?: { text: string; by: "opus" | "you"; at: number };
}

export interface Speed {
  // True generation speed: output tokens (reasoning included) over the time the
  // model was emitting them. Prompt reading, tool runs and the waits between
  // calls are not in the time. Null rather than a guess when no call had a
  // measurable generation time.
  avgTokPerSec: number | null;     // whole task (builder) or all calls (Opus, aggregates)
  recentTokPerSec: number | null;  // the same ratio over calls that finished in the last 60 s
}

// ── builder billing ──
// go: the OpenCode Go subscription. deepseek: the user's DeepSeek API key.
// Same model on both (DeepSeek V4.1 Flash 1017).
export type BuilderRoute = "go" | "deepseek" | "ember";
// auto: DeepSeek API off-peak, OpenCode Go in DeepSeek's peak hours.
export type RouterMode = "auto" | "go" | "deepseek" | "ember";
export const ROUTER_MODES: RouterMode[] = ["auto", "go", "deepseek", "ember"];

// GET /api/router -> RouterState; POST /api/router { mode } -> RouterState
export interface RouterState {
  mode: RouterMode;
  route: BuilderRoute | null;    // what a builder run started now gets
  model: string;                 // the OpenCode model id for that run
  pinnedByEnv: boolean;          // FOREMAN_MODEL is set and overrides the mode
  peakNow: boolean;              // inside DeepSeek's peak hours
  nextSwitchAt: number | null;   // auto mode: when the route flips next (epoch ms)
}

export interface Builder {
  id: string;
  project: ProjectKey;
  title: string;
  mode: "build" | "scout";
  state: TaskState;
  waitingReason?: string;          // why a queued task has not started
  route?: BuilderRoute;            // who bills the builder's current or last run
  effort?: string;                 // reasoning effort of that run (the model's #variant), e.g. "high"
  stalled: boolean;
  planStep?: string;
  dependsOn: string[];
  files: string[];
  branch?: string;
  worktree?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  lastActivityAt?: number;
  tokens: Tokens;
  costUsd: number;
  apiCostUsd?: number;             // what the tokens would cost at DeepSeek API prices (the Go plan bills $0)
  speed: Speed;
  recent: Action[];                // last 3 actions, newest last, for the card
  openQuestion?: Question;
  live: BuilderLive | null;        // what it is doing right now, null when not running
  context?: BuilderContext;        // live context window, running builders only
  summary?: string;                // from done
  risks?: string;
  artifacts: string[];             // absolute paths
}

// What a running builder is doing right now, from the OpenCode service's
// message parts. The live status line counts seconds locally from `since`.
export interface BuilderLive {
  // thinking: model reasoning; writing: model streaming a tool call's input
  // (can take minutes for a large call); tool: the tool call is running.
  phase: "thinking" | "writing" | "tool";
  tool?: string;               // tool name while writing or running (e.g. "shell")
  title?: string;              // short command, path or pattern, one line
  bytes?: number;              // writing only: input streamed so far
  since: number;               // when this phase began (epoch ms)
}

// Context window of one builder, from OpenCode's session context usage.
export interface ContextPart {
  label: string;
  tokens: number;
}

export interface BuilderContext {
  used: number;              // tokens in the window now (measured)
  limit: number;             // model window size
  compactAt: number | null;  // where OpenCode compacts automatically
  compactions: number;
  system: ContextPart[];     // system prompt parts (agent prompt, instructions, ...)
  toolsTokens: number;       // tool definitions
  model: string;
  measuredAt: number;
}

// ── diffs ──

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffHunk {
  header: string;           // the @@ line
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: DiffHunk[];
}

export interface TaskDiff {
  task: string;
  files: FileDiff[];
  truncated: boolean;
}

// GET /api/tasks/:id/diffstat: the task's added and deleted line counts only
// (git diff --numstat, untracked files counted by their lines), for the Diffs
// pane's list. Cheaper than a full TaskDiff. truncated: some untracked files
// were left out (too many, too big, or unreadable).
export interface TaskDiffStat {
  task: string;
  added: number;
  deleted: number;
  truncated: boolean;
}

// ── Opus (the orchestrator, run by the server through headless Claude Code) ──

export type OpusPhase =
  | "offline"            // no session process running for this project
  | "idle"               // waiting for your message
  | "thinking"           // model is generating
  | "tool"               // running a tool (see activity)
  | "waiting_builders"   // inside foreman wait_any
  | "reviewing"          // foreman result / diff
  | "merging"            // foreman merge
  | "needs_permission"   // a PermissionRequest is open
  | "asking_you"         // ended its turn with a question for you
  | "error";

export interface RateWindow {
  utilization: number;   // 0..1
  resetsAt: number;
}

export interface OpusState {
  project: ProjectKey;
  sessionId: string | null;
  phase: OpusPhase;
  activity?: string;     // one line, e.g. "foreman.merge tm3, tm4"
  since: number;         // when the phase started
  model: string | null;
  tokens: Tokens;        // this session
  apiEquivCostUsd: number; // estimate, from Claude Code's own cost figure
  speed: Speed;
  contextTokens: number | null; // input size of the last model call
  rateLimit?: { fiveHour?: RateWindow; sevenDay?: RateWindow };
  lastError?: string;
  processAlive: boolean;         // a claude process is running for this project
  effort: OpusEffort;            // effort the next/current process uses
  permissionMode: OpusPermissionMode; // auto runs safe actions without asking; manual asks for each
  live: BuilderLive | null;      // what the running process is doing right now
  context: OpusContext | null;   // null until the first model call
}

export type OpusEffort = "low" | "medium" | "high" | "xhigh" | "max";

// "auto" is Claude Code's own auto mode: safe actions run, risky ones stop.
// "manual" keeps the ask-for-every-tool behaviour outside the allow list.
export type OpusPermissionMode = "auto" | "manual";

export const OPUS_MODELS: readonly { id: string; label: string }[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
];
export const OPUS_EFFORTS: readonly OpusEffort[] = ["low", "medium", "high", "xhigh", "max"];
export const OPUS_PERMISSION_MODES: readonly OpusPermissionMode[] = ["auto", "manual"];

// Context diagnostics for the Opus session, from the stream.
export interface OpusContext {
  used: number;               // input + cache read + cache write of the last complete call
  limit: number;              // window size of the model in use
  startupTokens: number | null; // size of the first call of this process (system prompt + tools + first message)
  compactions: number;        // compact_boundary events in this session
  lastCompactAt: number | null;
  skills: string[];           // from system/init
  mcpServers: string[];       // connected servers from system/init
  toolCount: number;
}

export interface OpusSessionInfo {
  id: string;
  project: ProjectKey;
  startedAt: number;
  lastAt: number;
  firstMessage: string;  // first user message, clipped, as a title
  current: boolean;
}

export interface PermissionRequest {
  id: string;            // Claude Code's request_id
  project: ProjectKey;
  tool: string;
  input: unknown;
  description?: string;
  askedAt: number;
}

// ── usage ──

export interface UsageBucket {
  tokens: Tokens;
  costUsd: number;       // builders: real cost. opus: API-equivalent estimate
  apiCostUsd?: number;   // builders: the tokens at DeepSeek API prices, whatever the route bills
}

export interface GoWindow {
  percent: number;           // 0..100
  limited: boolean;
  resetsAt: number;
}

// The OpenCode Go subscription, from OpenCode's usage limits endpoint.
export interface OpencodeGoUsage {
  rolling: GoWindow;         // the 5-hour rolling window
  weekly: GoWindow;
  monthly: GoWindow;
  usageURL: string | null;
  fetchedAt: number;
}

export interface Usage {
  opencodeGo: OpencodeGoUsage | null;  // null when the service is off or not signed in
  builders: {
    today: UsageBucket;
    month: UsageBucket;
    byProject: Record<ProjectKey, UsageBucket>;
    aggregateTokPerSec: number;   // combined generation speed of the builders running now
    avgTokPerSec: number | null;  // generation speed across today's builder calls
  };
  opus: {
    today: UsageBucket;
    month: UsageBucket;
    byProject: Record<ProjectKey, UsageBucket>;
    avgTokPerSec: number | null;  // generation speed across all Opus calls that recorded one
  };
}

// ── snapshot and live events ──

export interface ServicesState {
  opencode: {
    state: "running" | "stopped" | "starting" | "unknown";
    startedByForeman: boolean;
    idleSince: number | null;     // no running builders since
    stopsAt: number | null;       // when foreman will stop it, if it will
  };
  idleMinutes: number;            // idle timeout for Opus and the OpenCode service
}

export interface Snapshot {
  at: number;
  services: ServicesState;
  projects: Project[];
  plans: Plan[];
  builders: Builder[];
  questions: Question[];         // open ones only
  permissions: PermissionRequest[];
  opus: OpusState[];
  usage: Usage;
}

export type ServerEvent =
  | { type: "snapshot"; data: Snapshot }
  | { type: "project"; data: Project }
  | { type: "plan"; data: Plan }
  | { type: "builder"; data: Builder }
  | { type: "action"; data: Action }
  | { type: "question"; data: Question }
  | { type: "question_resolved"; id: string; task: string }
  | { type: "permission"; data: PermissionRequest }
  | { type: "permission_resolved"; id: string }
  | { type: "opus"; data: OpusState }
  | { type: "opus_text"; project: ProjectKey; text: string } // streaming delta of Opus's current reply
  | { type: "usage"; data: Usage }
  | { type: "services"; data: ServicesState };

// ── HTTP API (all JSON; errors are { error: string } with a 4xx/5xx status) ──
//
// GET  /api/snapshot                              -> Snapshot
// GET  /api/events                                -> text/event-stream of ServerEvent (first event: snapshot)
// GET  /api/actions?project=&task=&actor=&kind=&before=&limit=   -> Action[] (newest last, default limit 200)
// GET  /api/tasks/:id                             -> TaskDetail
// GET  /api/tasks/:id/diff                        -> TaskDiff
// GET  /api/tasks/:id/diffstat                    -> TaskDiffStat
// POST /api/tasks/:id/stop                        -> OkResult
// POST /api/tasks/:id/message   { text }          -> OkResult  (note if running, reply otherwise)
// POST /api/tasks/:id/answer    { questionId, text } -> OkResult
// POST /api/tasks/:id/merge     { squash?: boolean }  -> OkResult
// POST /api/tasks/:id/discard                     -> OkResult
// GET  /api/opus/:project/sessions                -> OpusSessionInfo[]
// POST /api/opus/:project/message { text, attachments?: string[] } -> OkResult  (attachment ids from /api/uploads; starts or resumes the session)
// POST /api/opus/:project/settings { model?, effort?, permissionMode? } -> OkResult (restarts a live process on the same session)
// POST /api/uploads { project, name, type, data }  -> Attachment (data = base64; max 20 MB)
// POST /api/projects { mode: "existing", path, init?: boolean } | { mode: "new", parent?, name } -> Project
// DELETE /api/projects/:key                        -> OkResult (forget a registered project; never deletes files)
// POST /api/opus/:project/new                     -> OkResult
// POST /api/opus/:project/interrupt               -> OkResult
// POST /api/permissions/:id     { allow: boolean, message?: string } -> OkResult

export interface TaskDetail {
  builder: Builder;
  spec: string;
  questions: Question[];
  actions: Action[];     // full history, newest last
}

export interface Attachment {
  id: string;
  name: string;
  type: string;            // MIME type
  size: number;
  path: string;            // absolute path on disk (~/.foreman/attachments/<project>/...)
  isImage: boolean;
}

export type AddProjectRequest =
  | { mode: "existing"; path: string; init?: boolean }  // init: git init + first commit when the folder is not a repo yet
  | { mode: "new"; parent?: string; name: string };     // parent defaults to ~/Documents/Projects

export interface OkResult {
  ok: true;
  message: string;
}

// ── project rules (standing instructions every builder in a project gets) ──
// Stored in <projectRoot>/.foreman/rules.md (git-excluded, never committed).
// GET  /api/projects/:key/rules                    -> RulesState
// POST /api/projects/:key/rules { text }           -> RulesState (empty text deletes the file; max 16 KB)
export interface RulesState {
  text: string;
  path: string;              // absolute path of the rules file
  updatedAt: number | null;  // null when no rules are set
}
