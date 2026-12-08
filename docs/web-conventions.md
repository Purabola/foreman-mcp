# Foreman web dashboard: conventions for every task

Read this before you write code under `web/`. The full plan is `docs/web-dashboard-plan.md`.
The data contract is `web/shared/types.ts`. Do not change that file. If you need a change to it, ask the architect.

## Layout

```
web/
  package.json      the web app's own package (the repo root package.json is the MCP server; leave it alone)
  tsconfig.json
  vite.config.ts
  index.html
  shared/types.ts   contract (read-only for you)
  server/           Node 26 HTTP server, TypeScript run directly: `node web/server/index.ts`
    parse/          pure functions: raw data -> types from shared/types.ts
  app/              React 19 + TypeScript, built by Vite
    tokens.css      all colours, sizes, radii, fonts
    ui/             primitives
    panes/          one folder per pane
```

## TypeScript

- Strict mode. No `any`. Use `unknown` and narrow it.
- Server code must be erasable TypeScript, because Node runs it without a build: no `enum`, no `namespace`, no constructor parameter properties. Import with the `.ts` extension (`import { x } from "./store.ts"`). Use `import type` for types.
- Server code may import the existing JavaScript in `src/` (for example `import * as C from "../../src/core.js"`). Never copy logic out of `src/`.
- Server code uses Node built-ins only. No Express, no other server dependency.

## Allowed dependencies (web/package.json only)

react, react-dom, vite, @vitejs/plugin-react, typescript, @types/react, @types/react-dom, @types/node,
vitest, jsdom, @testing-library/react,
@fontsource/inter, @fontsource/jetbrains-mono, @fontsource/bricolage-grotesque.

Anything else: ask the architect first with `ask_architect`.

## Tests

- Server and parsers: `node --test web/server` (files named `*.test.ts`, using `node:test` and `node:assert/strict`).
- App: `cd web && npx vitest run`.
- Type check: `cd web && npx tsc --noEmit`.
- Your worktree has no `node_modules`. Run `cd web && npm install` before app work.

## Design rules (app)

- Dark only. Mission Control style: dense, hairline borders, mono for data.
- Colours come only from CSS variables in `app/tokens.css`. No hex values anywhere else.
- Fonts: Inter 400/500 for UI text. JetBrains Mono for commands, paths, diffs, numbers, transcripts. Bricolage Grotesque only for pane titles.
- Radius scale: 4px tags, 6px buttons and inputs, 8px panels and cards. No other radii. No pill buttons.
- Hover feedback by colour or border only, 120ms. No scale transforms, no glass, no gradients, no emoji icons.
- Status is never colour alone: always pair it with an icon or a word.
- Every clickable thing is a `<button>` or `<a>`. Icon-only buttons have `aria-label`. Visible `:focus-visible` ring in the accent colour.
- Respect `prefers-reduced-motion`: no animation under it.
- Icons: small inline SVG components in `app/ui/icons.tsx`, one consistent 16px stroke set. No icon library.

## Action rows (the look every timeline shares)

Copy the Claude Code CLI transcript shape:

```
● CMD   npm test                                   12:04:31  2.1s
  ⎿  14 passed
     1 failed: parser handles empty file
```

- A status dot: running (accent, pulsing unless reduced motion), ok (green), error (red), waiting (amber).
- A short kind tag in mono caps: CMD, READ, EDIT, WRITE, FIND, WEB, TOOL, SPEC, ASK, ANSWER, REPLY, NOTE, PROG, DONE, REVIEW, MERGE, DISCARD, STOP, MSG, TEXT, THINK, PERM, ERR.
- The title in mono, one line, ellipsis.
- `⎿` then the output, clipped to 2 lines in cards and 8 in timelines, with a "show more" button.
- The actor (you, opus, builder id) as a small label when the row is in a mixed timeline.

## Not allowed

- Reading `~/.foreman` or any agent transcript from the browser. Only the server reads files.
- `innerHTML`, `dangerouslySetInnerHTML`, `eval`.
- Network requests to anything other than this server.
