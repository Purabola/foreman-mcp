// ─────────────────────────────────────────────────────────────────────────────
// SAMPLE DATA. Not real foreman state.
//
// Used only by the `?sample` mode (?sample in the URL) so the shell, the
// gallery and screenshots can be seen without the dashboard server running.
// Everything here is typed against web/shared/types.ts and must stay so.
// ─────────────────────────────────────────────────────────────────────────────
import type {
  Action,
  ActionKind,
  Actor,
  Builder,
  Plan,
  PermissionRequest,
  Project,
  ProjectKey,
  Question,
  Snapshot,
  Tokens,
  Usage,
} from "../../shared/types.ts";

const P1: ProjectKey = "a1b2c3d4e5f6";
const P2: ProjectKey = "0f9e8d7c6b5a";

const MIN = 60_000;
// 2026-12-08 17:20 UTC, a plausible morning in California.
const T0 = Date.UTC(2026, 11, 8, 17, 20, 0);
const at = (minutes: number, seconds = 0): number => T0 + minutes * MIN + seconds * 1000;

const ZERO_TOKENS: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

function tokens(
  input: number,
  output: number,
  reasoning: number,
  cacheRead: number,
  cacheWrite: number,
): Tokens {
  return { input, output, reasoning, cacheRead, cacheWrite };
}

interface ActionInput {
  id: string;
  at: number;
  project?: ProjectKey;
  actor: Actor;
  target?: Actor;
  task?: string;
  kind: ActionKind;
  title: string;
  output?: string;
  status?: Action["status"];
  durationMs?: number;
  tokens?: Tokens;
}

function act(input: ActionInput): Action {
  return {
    id: input.id,
    at: input.at,
    project: input.project ?? P1,
    actor: input.actor,
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.task !== undefined ? { task: input.task } : {}),
    kind: input.kind,
    title: input.title,
    ...(input.output !== undefined ? { output: input.output } : {}),
    status: input.status ?? "ok",
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    ...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
  };
}

export const sampleActions: Action[] = [
  // ── project 1: the foreman dashboard itself ──
  act({
    id: "a-001",
    at: at(0),
    actor: "opus",
    target: "builder:tm1",
    task: "tm1",
    kind: "spec",
    title: "App foundation: Vite shell, tokens, primitives, store",
    output: "Files: web/package.json, web/tsconfig.json, web/app/. Acceptance: tsc + vitest.",
  }),
  act({
    id: "a-002",
    at: at(2, 10),
    actor: "builder:tm1",
    task: "tm1",
    kind: "read",
    title: "web/shared/types.ts",
  }),
  act({
    id: "a-003",
    at: at(3, 40),
    actor: "builder:tm1",
    task: "tm1",
    kind: "command",
    title: "npm install",
    output: "added 214 packages in 12.4s",
    durationMs: 12_400,
  }),
  act({
    id: "a-004",
    at: at(5, 5),
    actor: "builder:tm1",
    task: "tm1",
    kind: "write",
    title: "web/app/tokens.css",
    output: "+96 -0",
  }),
  act({
    id: "a-005",
    at: at(6, 30),
    actor: "builder:tm1",
    task: "tm1",
    kind: "edit",
    title: "web/app/store.ts",
    output: "+148 -0",
  }),
  act({
    id: "a-006",
    at: at(8),
    actor: "builder:tm1",
    task: "tm1",
    kind: "progress",
    title: "store.ts written, tests next",
  }),
  act({
    id: "a-007",
    at: at(9, 20),
    actor: "you",
    target: "builder:tm2",
    task: "tm2",
    kind: "note",
    title: "Keep the plan bar segmented, not a single bar",
  }),
  act({
    id: "a-008",
    at: at(10, 45),
    actor: "builder:tm1",
    task: "tm1",
    kind: "search",
    title: "useSyncExternalStore",
    output: "web/app/store.ts:4",
  }),
  act({
    id: "a-009",
    at: at(11, 15),
    actor: "builder:tm1",
    task: "tm1",
    kind: "command",
    title: "npm test",
    output: "Tests  14 passed\nTest Files  3 passed\nDuration  2.31s",
    durationMs: 2_310,
    tokens: tokens(18_400, 620, 180, 96_000, 8_000),
  }),
  act({
    id: "a-010",
    at: at(12, 40),
    actor: "builder:tm1",
    task: "tm1",
    kind: "command",
    title: "npm test",
    output: "Tests  1 failed\n✕ clips output to maxLines\nTests  13 passed",
    status: "error",
    durationMs: 2_050,
  }),
  act({
    id: "a-011",
    at: at(13, 55),
    actor: "builder:tm1",
    task: "tm1",
    kind: "edit",
    title: "web/app/ui/ActionRow.tsx",
    output: "+2 -2",
  }),
  act({
    id: "a-012",
    at: at(15, 5),
    actor: "builder:tm1",
    task: "tm1",
    kind: "tool",
    title: "foreman_report_progress",
    output: "ActionRow tests green",
  }),
  act({
    id: "a-013",
    at: at(16, 20),
    actor: "opus",
    task: "tm1",
    kind: "thinking",
    title: "Tokens pass contrast on all three surfaces; faint stays decorative.",
    output: "Checked 8 foregrounds against bg, panel and panel-2.",
  }),
  act({
    id: "a-014",
    at: at(17, 30),
    actor: "builder:tm2",
    task: "tm2",
    kind: "progress",
    title: "Plan bar reads 3/7 from plan.steps",
  }),
  act({
    id: "a-015",
    at: at(18, 10),
    actor: "builder:tm2",
    task: "tm2",
    kind: "edit",
    title: "web/app/panes/dashboard/index.tsx",
    output: "+212 -0",
    tokens: tokens(22_100, 840, 240, 118_000, 9_200),
  }),
  act({
    id: "a-016",
    at: at(19, 25),
    actor: "builder:tm2",
    target: "opus",
    task: "tm2",
    kind: "question",
    title: "Keep non-ASCII characters in slugs, or strip them?",
    output: "Options:\n1. Keep them (UTF-8 slugs)\n2. Strip to ASCII\nDefault if nobody answers: keep them",
    status: "waiting",
  }),
  act({
    id: "a-017",
    at: at(20, 40),
    actor: "opus",
    target: "builder:tm2",
    task: "tm2",
    kind: "answer",
    title: "Strip to ASCII; we normalise slugs server-side",
    output: "Use https://.../ascii and log the original in the audit line.",
  }),
  act({
    id: "a-018",
    at: at(22, 5),
    actor: "builder:tm5",
    kind: "command",
    title: "npm test",
    output: "Tests  3 failed\n✕ handles empty <item>\n✕ handles CDATA\n✕ trims title\nTests  41 passed",
    status: "error",
    durationMs: 3_800,
    project: P2,
  }),
  act({
    id: "a-019",
    at: at(24, 15),
    actor: "builder:tm4",
    task: "tm4",
    kind: "done",
    title: "Server: snapshot and SSE endpoints",
    output: "Snapshot and SSE are live. 12 tests pass.",
  }),
  act({
    id: "a-020",
    at: at(25, 30),
    actor: "opus",
    task: "tm4",
    kind: "review",
    title: "tm4 diff: web/server/index.ts",
    output: "6 files, +512 -18. SSE sends the snapshot first.",
  }),
  act({
    id: "a-021",
    at: at(26, 45),
    actor: "opus",
    task: "tm4",
    kind: "merge",
    title: "Merge tm4 into main",
    output: "main: 6 files changed, +512 -18",
  }),
  act({
    id: "a-022",
    at: at(28, 10),
    actor: "opus",
    kind: "permission",
    title: "Bash: npm run build",
    output: "Run npm run build in web/ to verify the Vite config.",
    status: "waiting",
  }),
  act({
    id: "a-023",
    at: at(29, 25),
    actor: "builder:tm5",
    kind: "read",
    title: "src/feed/parse.ts",
    project: P2,
  }),
  act({
    id: "a-024",
    at: at(30, 40),
    actor: "builder:tm5",
    kind: "edit",
    title: "src/feed/parse.ts",
    output: "+18 -4",
    project: P2,
  }),
  act({
    id: "a-025",
    at: at(31, 50),
    actor: "builder:tm5",
    kind: "search",
    title: "rss|atom",
    output: "src/feed/parse.ts:41\nsrc/feed/parse.ts:88",
    project: P2,
  }),
  act({
    id: "a-026",
    at: at(33, 10),
    actor: "builder:tm5",
    target: "opus",
    task: "tm5",
    kind: "question",
    title: "Should a feed with zero items be an error or an empty list?",
    status: "waiting",
    project: P2,
  }),
  act({
    id: "a-027",
    at: at(34, 20),
    actor: "opus",
    target: "builder:tm5",
    task: "tm5",
    kind: "answer",
    title: "Empty list, with a warning log",
    project: P2,
  }),
  act({
    id: "a-028",
    at: at(35, 30),
    actor: "builder:tm5",
    task: "tm5",
    kind: "tool",
    title: "foreman_ask_architect",
    output: "Answered in 21 s",
    project: P2,
  }),
  act({
    id: "a-029",
    at: at(36, 40),
    actor: "builder:tm5",
    task: "tm5",
    kind: "progress",
    title: "Found the crash: empty <item>.",
    project: P2,
  }),
  act({
    id: "a-030",
    at: at(37, 55),
    actor: "builder:tm5",
    task: "tm5",
    kind: "thinking",
    title: "The parser assumes at least one item per feed.",
    output: "Index of items[0] is used before the length check.",
    project: P2,
  }),
  act({
    id: "a-031",
    at: at(38, 20),
    actor: "builder:tm5",
    task: "tm5",
    kind: "error",
    title: "npm test",
    output: "TypeError: Cannot read properties of undefined (reading 'length')\n    at parseFeed (src/feed/parse.ts:63:19)",
    status: "error",
    project: P2,
  }),
  act({
    id: "a-032",
    at: at(39, 10),
    actor: "you",
    target: "builder:tm5",
    task: "tm5",
    kind: "stop",
    title: "Stop tm5",
    output: "Stopped by you.",
    project: P2,
  }),
  act({
    id: "a-033",
    at: at(40, 15),
    actor: "opus",
    task: "tm5",
    kind: "discard",
    title: "Discard tm5",
    output: "Worktree removed.",
    project: P2,
  }),
  act({
    id: "a-034",
    at: at(41, 25),
    actor: "you",
    target: "opus",
    kind: "message",
    title: "Why is the SSE stream reconnecting every 10 s?",
  }),
  act({
    id: "a-035",
    at: at(42, 40),
    actor: "opus",
    target: "you",
    kind: "message",
    title: "The dev proxy was buffering. Set accept-encoding: identity on proxyReq.",
  }),
  act({
    id: "a-036",
    at: at(43, 50),
    actor: "opus",
    kind: "web",
    title: "https://vite.dev/config/server-options",
    output: "proxy.configure receives the http-proxy instance.",
    durationMs: 1_120,
  }),
  act({
    id: "a-037",
    at: at(44, 30),
    actor: "builder:tm2",
    task: "tm2",
    kind: "command",
    title: "npx vitest run",
    status: "running",
    output: "Test Files  2 passed\nTests  9 passed...",
  }),
  act({
    id: "a-038",
    at: at(45, 20),
    actor: "builder:tm2",
    task: "tm2",
    kind: "edit",
    title: "web/app/panes/dashboard/index.tsx",
    output: "+41 -6",
  }),
  act({
    id: "a-039",
    at: at(46, 10),
    actor: "builder:tm5",
    kind: "web",
    title: "https://www.rfc-editor.org/rfc/rfc4287",
    output: "Atom 1.0: entry elements may be empty.",
    project: P2,
  }),
  act({
    id: "a-040",
    at: at(46, 50),
    actor: "builder:tm4",
    kind: "text",
    title: "Snapshot includes plans, builders, questions and usage.",
  }),
  act({
    id: "a-041",
    at: at(47, 30),
    actor: "builder:tm1",
    task: "tm1",
    kind: "progress",
    title: "Primitives done. Writing store tests.",
  }),
  act({
    id: "a-042",
    at: at(48, 15),
    actor: "builder:tm5",
    kind: "reply",
    title: "Rerun only the parser tests after the reply.",
    project: P2,
  }),
  act({
    id: "a-043",
    at: at(49),
    actor: "builder:tm2",
    target: "opus",
    task: "tm2",
    kind: "reply",
    title: "Slug rule applied; plan bar shows 3/7.",
  }),
];

function pick(id: string): Action {
  const found = sampleActions.find((action) => action.id === id);
  if (found === undefined) throw new Error(`sample action missing: ${id}`);
  return found;
}

export const sampleQuestion: Question = {
  id: "q-1",
  task: "tm2",
  project: P1,
  text: "Keep non-ASCII characters in slugs, or strip them?",
  options: ["Keep them (UTF-8 slugs)", "Strip to ASCII"],
  builderDefault: "Keep them (UTF-8 slugs)",
  askedAt: at(19, 25),
};

export const sampleProjects: Project[] = [
  {
    key: P1,
    root: "/Users/purabola/code/foreman-mcp",
    name: "foreman-mcp",
    branch: "main",
    lastActivityAt: at(49),
  },
  {
    key: P2,
    root: "/Users/purabola/code/blog-engine",
    name: "blog-engine",
    branch: "feat/rss-feed",
    lastActivityAt: at(46, 50),
  },
];

export const samplePlans: Plan[] = [
  {
    project: P1,
    goal: "Ship the foreman web dashboard",
    steps: [
      { id: "s1", title: "Types: the shared contract", status: "done" },
      { id: "s2", title: "Server: snapshot and SSE", status: "done" },
      {
        id: "s3",
        title: "App foundation: shell, tokens, store",
        status: "doing",
        note: "tm1 running",
      },
      { id: "s4", title: "Dashboard pane", status: "todo", note: "tm2 starting" },
      { id: "s5", title: "Talk pane", status: "todo" },
      { id: "s6", title: "Opus pane and chat", status: "todo" },
      {
        id: "s7",
        title: "PWA and launch command",
        status: "blocked",
        note: "needs the manifest decision",
      },
    ],
    updatedAt: at(5),
  },
  {
    project: P2,
    goal: "Add an RSS feed to the blog engine",
    steps: [
      { id: "s1", title: "Reverse proxy caching", status: "done" },
      { id: "s2", title: "Feed parser", status: "doing" },
      { id: "s3", title: "Sitemap entries", status: "todo" },
    ],
    updatedAt: at(36),
  },
];

export const sampleBuilders: Builder[] = [
  {
    id: "tm1",
    project: P1,
    title: "App foundation: shell, tokens, store",
    mode: "build",
    state: "running",
    stalled: false,
    planStep: "s3",
    dependsOn: [],
    files: [
      "web/package.json",
      "web/tsconfig.json",
      "web/vite.config.ts",
      "web/app/tokens.css",
      "web/app/store.ts",
      "web/app/ui/",
    ],
    branch: "foreman/tm1",
    worktree: "/Users/purabola/code/foreman-mcp/.foreman/wt/tm1",
    createdAt: at(-25),
    startedAt: at(-24),
    lastActivityAt: at(47, 30),
    tokens: tokens(210_400, 34_800, 9_200, 1_180_000, 96_000),
    costUsd: 0.0412,
    speed: { avgTokPerSec: 52.4, recentTokPerSec: 61.8 },
    recent: [pick("a-010"), pick("a-012"), pick("a-041")],
    artifacts: [],
  },
  {
    id: "tm2",
    project: P1,
    title: "Dashboard pane: plan bar and builders grid",
    mode: "build",
    state: "running",
    stalled: false,
    planStep: "s4",
    dependsOn: ["tm1"],
    files: ["web/app/panes/dashboard/"],
    branch: "foreman/tm2",
    worktree: "/Users/purabola/code/foreman-mcp/.foreman/wt/tm2",
    createdAt: at(-18),
    startedAt: at(-17),
    lastActivityAt: at(49),
    tokens: tokens(96_800, 12_600, 3_400, 420_000, 31_000),
    costUsd: 0.0187,
    speed: { avgTokPerSec: 48.1, recentTokPerSec: 54.3 },
    recent: [pick("a-037"), pick("a-038"), pick("a-043")],
    openQuestion: sampleQuestion,
    artifacts: [],
  },
  {
    id: "tm3",
    project: P1,
    title: "Talk pane: filters and timeline",
    mode: "build",
    state: "queued",
    waitingReason: "waiting for a free worktree slot",
    stalled: false,
    planStep: "s5",
    dependsOn: ["tm1", "tm2"],
    files: [],
    createdAt: at(-10),
    tokens: ZERO_TOKENS,
    costUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    recent: [],
    artifacts: [],
  },
  {
    id: "tm4",
    project: P1,
    title: "Server: snapshot and SSE endpoints",
    mode: "build",
    state: "done",
    stalled: false,
    planStep: "s2",
    dependsOn: [],
    files: ["web/server/index.ts", "web/server/store.ts"],
    branch: "foreman/tm4",
    worktree: "/Users/purabola/code/foreman-mcp/.foreman/wt/tm4",
    createdAt: at(-90),
    startedAt: at(-88),
    endedAt: at(24, 15),
    lastActivityAt: at(24, 15),
    tokens: tokens(184_000, 28_400, 6_100, 940_000, 72_000),
    costUsd: 0.0314,
    speed: { avgTokPerSec: 44.7, recentTokPerSec: null },
    recent: [pick("a-019"), pick("a-020"), pick("a-021")],
    summary: "Snapshot and SSE are live. 12 tests pass.",
    risks: "SSE through the Vite dev proxy was buffering until accept-encoding: identity.",
    artifacts: ["/Users/purabola/code/foreman-mcp/.foreman/wt/tm4/report.md"],
  },
  {
    id: "tm5",
    project: P2,
    title: "RSS parser: handle malformed feed",
    mode: "scout",
    state: "failed",
    stalled: false,
    planStep: "s2",
    dependsOn: [],
    files: ["src/feed/parse.ts"],
    branch: "foreman/tm5",
    worktree: "/Users/purabola/code/blog-engine/.foreman/wt/tm5",
    createdAt: at(-40),
    startedAt: at(-39),
    endedAt: at(39, 10),
    lastActivityAt: at(39, 10),
    tokens: tokens(64_200, 8_300, 2_100, 240_000, 18_000),
    costUsd: 0.0091,
    speed: { avgTokPerSec: 39.2, recentTokPerSec: null },
    recent: [pick("a-029"), pick("a-031"), pick("a-033")],
    summary: "Parser still crashes on an empty <item>.",
    risks: "Stopped before the empty-item fix landed.",
    artifacts: [],
  },
];

export const samplePermission: PermissionRequest = {
  id: "perm-1",
  project: P1,
  tool: "Bash",
  input: {
    command: "npm run build",
    description: "Build the web app once to check the Vite config",
  },
  description: "Run npm run build in web/",
  askedAt: at(28, 10),
};

export const sampleUsage: Usage = {
  builders: {
    today: {
      tokens: tokens(1_842_000, 268_400, 61_300, 9_240_000, 742_000),
      costUsd: 12.84,
    },
    month: {
      tokens: tokens(21_600_000, 3_100_000, 740_000, 98_000_000, 8_400_000),
      costUsd: 168.42,
    },
    byProject: {
      [P1]: {
        tokens: tokens(1_420_000, 196_200, 44_800, 7_180_000, 560_000),
        costUsd: 9.71,
      },
      [P2]: {
        tokens: tokens(422_000, 72_200, 16_500, 2_060_000, 182_000),
        costUsd: 3.13,
      },
    },
    aggregateTokPerSec: 118.4,
    avgTokPerSec: 46.2,
  },
  opus: {
    today: {
      tokens: tokens(156_000, 18_400, 4_100, 1_240_000, 112_000),
      costUsd: 3.47,
    },
    month: {
      tokens: tokens(2_840_000, 302_000, 74_000, 21_400_000, 1_980_000),
      costUsd: 41.2,
    },
    byProject: {
      [P1]: {
        tokens: tokens(129_000, 15_200, 3_400, 1_020_000, 93_000),
        costUsd: 2.86,
      },
      [P2]: {
        tokens: tokens(27_000, 3_200, 700, 220_000, 19_000),
        costUsd: 0.61,
      },
    },
    avgTokPerSec: 38.2,
  },
};

export const sampleSnapshot: Snapshot = {
  at: at(49),
  projects: sampleProjects,
  plans: samplePlans,
  builders: sampleBuilders,
  questions: [sampleQuestion],
  permissions: [samplePermission],
  opus: [
    {
      project: P1,
      sessionId: "opus-session-1",
      phase: "reviewing",
      activity: "foreman.diff tm2",
      since: at(43),
      model: "claude-opus-4-1",
      tokens: tokens(12_400, 1_180, 0, 86_000, 9_200),
      apiEquivCostUsd: 0.38,
      speed: { avgTokPerSec: 38.2, recentTokPerSec: 44.1 },
      contextTokens: 96_400,
      rateLimit: {
        fiveHour: { utilization: 0.42, resetsAt: at(120) },
        sevenDay: { utilization: 0.31, resetsAt: at(4 * 24 * 60) },
      },
    },
    {
      project: P2,
      sessionId: null,
      phase: "offline",
      since: at(39, 10),
      model: null,
      tokens: ZERO_TOKENS,
      apiEquivCostUsd: 0,
      speed: { avgTokPerSec: null, recentTokPerSec: null },
      contextTokens: null,
    },
  ],
  usage: sampleUsage,
};

/** Streaming Opus reply text, one entry per project. */
export const sampleOpusText: Record<ProjectKey, string> = {
  [P1]: "tm2 is close: the plan bar segments and the builders grid look right. I will check the diff",
  [P2]: "",
};
