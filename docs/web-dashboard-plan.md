# Foreman web dashboard: plan

Status: draft for approval, 2026-12-08.

## Decisions you made

| Topic | Decision |
|---|---|
| Look | Mission Control style (your second image): dark, dense, mono data, small status tags. Claude orange accent. |
| Platform | Local web app on this Mac, installable as a PWA. Listens on 127.0.0.1 only. |
| Opus | The dashboard server runs its own Opus through headless Claude Code. One resumable session per project, "New session" button, old sessions listed. |
| Opus permissions | Safe reads, git and foreman tools are pre-allowed. Anything else becomes an Allow / Deny card. Edit, Write and NotebookEdit are always blocked by flag. |
| Projects | One dashboard for all projects, with a project switcher. |
| Your actions | Stop a builder, message a builder, approve merge or discard, answer builder questions yourself. |
| Talk | One timeline with filter chips (builder, action type). |
| Diffs | Unified, per file, collapsible, syntax colour. |
| Usage | Builders: tokens, cost, avg tok/s, aggregate tok/s. Opus: tokens in/out/cache, API-equivalent cost (labelled estimate), tok/s. |
| Alerts | Needs-you badge in sidebar and tab title, plus a macOS notification when Opus asks you something or needs a permission. |
| Old plugin | Disable it fully (pane and edit guard). Desktop /foreman relies on the skill rule. |
| Who builds | Foreman builds it. I plan, write specs and review every diff. DeepSeek builders write the code. |

## Architecture

```
foreman-mcp/
  src/                existing: core.js, server.js (MCP), snapshot.js, tail.js
  web/
    shared/types.ts   the contract: Action, Builder, Plan, OpusState, Usage, API and SSE messages
    server/           Node 26, TypeScript run directly (native type stripping), no framework
      index.ts        HTTP on 127.0.0.1:4319, REST for actions, one SSE stream for live data
      store.ts        reads ~/.foreman through core.js, watches files, emits typed events
      opus.ts         Opus session manager: spawns `claude -p` with stream-json in and out,
                      answers permission requests as the host, keeps session ids per project
      parse/
        opencode.ts   builder events.jsonl -> Action[]
        foreman.ts    log.jsonl (spec, question, answer, merge...) -> Action[]
        claude.ts     Opus stream-json -> Action[] and usage
      notify.ts       macOS notifications
    app/              React + TypeScript + Vite
      tokens.css      every colour, size and radius lives here and nowhere else
      ui/             primitives: Panel, Tag, Meter, Stat, ActionRow, DiffFile, Card, Sidebar
      panes/          Dashboard, Opus, Builders, BuilderDetail, Talk, Diffs, Usage, Plan
      store.ts        one client store fed by the SSE stream
```

### The one model that keeps it clean

Talk, the builder cards, builder detail and the Opus pane all render the same `Action` type with one `ActionRow` component. No pane parses raw transcripts.

```ts
type Action = {
  id: string; at: number;
  actor: "you" | "opus" | `builder:${string}`;
  kind: "command" | "read" | "edit" | "write" | "search" | "web"
      | "spec" | "question" | "answer" | "review" | "merge" | "discard"
      | "note" | "text" | "thinking" | "permission";
  title: string;            // e.g. "npm test", "src/pipeline.rs", "Merge tm1, tm2"
  output?: string;          // tail of command output, answer text, diff stat
  status: "running" | "ok" | "error" | "waiting";
  task?: string; tokens?: { in: number; out: number; cache?: number };
};
```

`ActionRow` copies the Claude Code CLI shape: a status dot, a kind tag, the title in mono, then `⎿` and the output, clipped to a few lines with "show more".

### Data flow

- The server is the only reader of `~/.foreman` and of the Opus process. The browser never reads files.
- On connect, the browser gets one full snapshot, then small typed events over SSE.
- Your actions are REST calls: `POST /api/opus/:project/message`, `/api/tasks/:id/stop`, `/message`, `/answer`, `/merge`, `/discard`, `/api/permissions/:id`.
- The existing MCP server is unchanged. Builders and the MCP tools keep working without the dashboard.

### Speed numbers

- Builder avg tok/s: output tokens divided by model time, from `step_start` and `step_finish` timestamps.
- Aggregate tok/s: sum of output tokens from all running builders over the last 60 s, divided by 60.
- Opus tok/s: output tokens per assistant message divided by its stream time.

## Screens

Sidebar on the left: project switcher, then Dashboard, Opus, Builders, Talk, Diffs, Usage, each with a count or a needs-you badge. Status bar at the bottom: live dot, builders running, aggregate tok/s, today's cost.

Dashboard:

```
┌ Opus ── reviewing tm3 ── 12.4k in / 1.1k out ── 38 tok/s ─────────── [message Opus…] ┐
├ Needs you (2) ─────────────────────────────────────────────────────────────────────┤
│ ? tm4 asks: keep non-ASCII in slugify?                      [answer] [let Opus]   │
│ ! Opus wants to run: rm -rf dist                            [allow]  [deny]       │
├ Plan ── 3/7 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━──────────────────── 43% ─────────────┤
│ ✓ Parser   ✓ Server   ● Dashboard pane   ○ Talk pane   ○ Usage   ○ Opus   ○ PWA   │
├ Builders ── 3 running · 1 waiting · 2 done ───────────────────────────────────────┤
│ ┌ tm3 Dashboard pane ─ running 4m ┐ ┌ tm4 Talk pane ─ asking ┐ ┌ tm5 … ┐            │
│ │ CMD  npm test                   │ │ ?  keep non-ASCII…     │ │       │            │
│ │ ⎿ 14 passed, 1 failed           │ │                        │ │       │            │
│ │ 21k tok · $0.004 · 52 tok/s     │ │ 8k tok · $0.001        │ │       │            │
│ └─────────────────────────────────┘ └────────────────────────┘ └───────┘            │
└───────────────────────────────────────────────────────────────────────────────────┘
```

Plan steps become a segmented progress bar plus step chips (done, doing, todo), not `[X]` text.

## Design tokens (first pass)

| Token | Value | Why |
|---|---|---|
| Ground | `#141413` | Claude's own dark ground, so the accent sits where it was made to sit |
| Panel | `#1F1E1D`, border `#2E2D2A` | One step up from ground, hairline borders like your second image |
| Text | `#E8E6DC` (14.7:1) | Warm off-white on the warm ground |
| Muted | `#9C9A92` (6.5:1) | Labels and timestamps, passes 4.5:1 |
| Accent | `#D97757` Claude orange (5.9:1 on ground) | `OVERRIDE: domain hue → #D97757 [brand: user asked for Claude orange]` |
| Status | green ok, amber waiting, red error, blue info | Always paired with an icon or a word, never colour alone |
| Type | Inter 400/500 for UI, JetBrains Mono for transcripts, diffs and numbers, Bricolage Grotesque for the few pane titles | Mono carries the data, as in your images; display face only on titles |
| Radius | 4 px tags, 6 px buttons, 8 px panels | A scale, not one value |

## Build phases

Each phase is foreman tasks. I write the specs and review each diff before merge.

0. **Setup (me, before any builder starts).** `git init` and a first commit of foreman-mcp, since foreman needs a git repo. Disable the old plugin in `~/.claude/settings.json`. Run a headless Opus spike to confirm the flags and that it uses your subscription (see risks).
1. **Foundation.** `shared/types.ts` (I write its full content into the spec), server skeleton with snapshot and SSE, Vite app shell with sidebar, tokens and primitives. Types first, then server and app shell in parallel.
2. **Parsers.** `opencode.ts`, `foreman.ts`, `claude.ts` in parallel, each with tests on real recorded events.
3. **Panes.** Dashboard, Builders with detail, Talk, Diffs, Usage in parallel, all on the primitives.
4. **Opus.** Session manager, Opus pane, chat box, permission cards, session list.
5. **Finish.** Notifications, PWA manifest, `foreman web` launch command, README.

After each phase I check the UI myself in the browser pane against the design rules, then show you screenshots.

## Risks and open points

- **Opus billing.** `~/.claude/settings.json` sets `ANTHROPIC_BASE_URL` (a local proxy on port 8102, not running now) and an `ANTHROPIC_API_KEY`. A headless `claude` started by the server may inherit these and bill the API key instead of your subscription. The phase 0 spike checks this before anything else. I will not print the values.
- **Foreman builds foreman.** Builders work in worktrees under `web/`. Merges land in the live checkout, but they do not touch `src/`, so running builders are not affected.
- **Headless permission flow.** Claude Code supports a host answering permission requests over stream-json. The spike confirms the exact message shape.
- **Not in v1:** light theme, phone access, side-by-side diffs, several Opus sessions at once per project.
