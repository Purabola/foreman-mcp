# Foreman web dashboard: developer guide

The dashboard is a local web app: a Node server that reads `~/.foreman`, and a
React app that renders the typed data it sends. Start it with `npm run web`.

Read `docs/web-conventions.md` before you write code under `web/`. The data
contract is `web/shared/types.ts`.

## Layout

```
web/
  index.html        app shell; PWA links, service worker registration
  public/           copied to dist/ as-is: manifest, icons, sw.js
  shared/types.ts   the contract. Server and app both import it. Do not change it.
  server/           Node 26 runs these .ts files directly. No framework.
    index.ts        entry: `node web/server/index.ts`, PORT, default 4319
    http.ts         REST under /api, one SSE stream, and the built app from dist/
    store.ts        reads ~/.foreman through ../src/core.js, watches, emits events
    opus.ts         Opus session manager (headless Claude Code over stream-json)
    parse/          raw files -> types: opencode, foreman, claude
    notify.ts       macOS notifications
  app/              React 19 + TypeScript, built by Vite
    main.tsx        fonts, tokens, styles, then App
    App.tsx         sidebar, project switcher, route -> pane
    router.ts       hash routes
    store.ts        one client store, fed by the SSE stream
    api.ts          the REST calls your own actions use
    tokens.css      every colour, size, radius and font
    ui/             primitives
    panes/          one folder per pane
    dev/            sample data and the gallery
```

## Run it

Production shape (what a user does):

```
npm run web              # build if stale, serve, open the browser
npm run web -- --no-open # serve only
```

`src/web.js` builds `web/dist` when it is missing or older than a file under
`web/app`, `web/shared` or `web/index.html`, installs `web/node_modules` when
that is missing, then runs `node web/server/index.ts` in the foreground. It
listens on 127.0.0.1:4319 unless `PORT` says otherwise. `web/server` runs from
source, so server edits need no build. `web/public` is copied by the build, so
after editing the manifest, the icons or `sw.js`, run `cd web && npm run build`
once (or delete `web/dist`).

## Start at login

On macOS, `src/web.js` can install a launch agent so the server is up after
every login:

```
npm run web -- --install-login-item     # write the plist and bootstrap it
npm run web -- --login-item-status      # plist present? job loaded? server answering?
npm run web -- --uninstall-login-item   # bootout and delete the plist
```

Install writes `~/Library/LaunchAgents/com.foreman.web.plist`: it runs
`<node> <src/web.js> --no-open` from the repo root, starts at login, and
restarts after a crash (not after a clean "already running" exit). The plist
gets `HOME`, `PORT` and a `PATH` that includes node's directory, Homebrew and
`~/.local/bin` (where `claude` lives). All output goes to `~/.foreman/web.log`.

`<node>` is the stable node, not the versioned one this command happens to run
under: `/opt/homebrew/bin/node` or `/usr/local/bin/node` when that exists and
runs, else `command -v node` from the login shell, else `process.execPath`. A
`brew upgrade node` therefore does not break the login item (the Cellar path it
would otherwise name is deleted by the upgrade).

The server listens before it reads project data, and every git call has a
timeout that kills it: macOS privacy protection can make a child process hang
forever inside `~/Documents`, `~/Desktop` or `~/Downloads` until the folder is
allowed. A project in one of those folders shows with `branch` null and does not
hold up the dashboard; one line per folder goes to `~/.foreman/web.log`:

```
foreman web: macOS blocked access to <path>. Allow it in System Settings >
Privacy & Security > Files and Folders (or Full Disk Access) for <node path>.
```

`--login-item-status` prints that line when the server does not answer. The
snapshot has no field for it, so it stays in the log.

Because the login item starts the server with `--no-open`, `npm run web` finds
it already running and only opens the browser. The server starts the OpenCode
service when it is needed, and stops it after the idle time only if the server
started it.

Dev mode, two terminals:

```
node web/server/index.ts                    # the API on 4319
cd web && npm run dev -- --port 5179 --strictPort
```

Open http://localhost:5179/. The Vite server proxies `/api` (SSE included) to
4319, and the server allows the 5179 origin for POSTs. Keep the port: 5179 is
the one origin the server accepts from the dev server.

`cd web && npm run dev -- --port 5179` plus `?sample` in the URL renders the
whole shell with sample data and no server. `#/gallery` shows every primitive
with sample props (dev only).

## Live builder status: thinking and waiting for output

`opencode run --format json` writes a tool event to `events.jsonl` only after
the tool has finished. A builder running a five-minute test command therefore
looks stuck in the transcript until the command returns. The builder view fills
that gap from the OpenCode background service (the one `services.ts` already
manages), so the timeline can end with a live line:

```
Thinking · 4s
Waiting for output · shell npm test · 12s
```

What the service offers (probed against the running service, `GET /openapi.json`
lists the routes):

- `GET /api/session/{sessionID}/message?limit=1&order=desc` returns
  `{ data: [newest message] }` (about 2 KB). Its `content` parts carry the live
  picture: a tool part has `name`, `state.status` (`running` while it executes)
  and `time.ran`; a reasoning part has `time.created` and no `time.completed`
  while the model is thinking. A newer assistant message with no parts yet, or
  a user message the model has not answered, is also thinking.
- `GET /api/session/active` returns `{ data: { "ses_...": { type: "running" } } }`
  for sessions whose agent is running right now.
- `GET /api/event` is an SSE stream and works, but it did **not** deliver
  `session.tool.*` / `session.reasoning.*` events for a plain `opencode run`
  session: only `server.connected` and events from other locations arrived. So
  live status polls instead: every 2 s, only while a builder is running, and
  never for builders that stopped. The service manager drops the entry when the
  builder ends.

The parsed value is `Builder.live` (`BuilderLive` in `shared/types.ts`): a phase
(`thinking` or `tool`), the tool name and short command/path, and `since`. The
server sends a new builder event only when the phase, tool or title changes, so
the poll is not a stream of events. The browser counts the seconds itself from
`since` and stops when the builder stops.

Reasoning text needs a flag: `runBuilder` in `src/core.js` passes `--thinking`,
which makes `opencode run --format json` write `reasoning` parts with `text`
and `time.start`/`time.end`. `parse/opencode.ts` turns each finished part into a
`thinking` Action with a `durationMs` and the full reasoning text as output.
The UI shows it collapsed as `Thought for 7s`; the row is the expander
(`<button aria-expanded>`), and the text appears below in a readable, scrolling
block. An empty reasoning part (the model reports thinking time but no text)
still shows `Thought for 7s`, with no expander.

## Tests

```
node --test web/server          # parsers, store, http (node:test)
cd web && npx vitest run        # app components and pure app logic
cd web && npx tsc --noEmit      # type check both sides
```

The acceptance command for the dashboard is:

```
node --check src/web.js && cd web && npx vite build
```

## Add a pane

1. Make `web/app/panes/<name>/index.tsx` with one exported component, for
   example `export function ReportsPane(): ReactNode`. It takes no props; it
   reads the store with `useStore`. Data it needs must already be in the
   snapshot; if not, add it to the server first.
2. Add the name to `PANES` in `web/app/router.ts` (`as const` array).
3. Add the component to the `switch` in `renderRoute` in `web/app/App.tsx`, and
   a `NavItem` to `nav` with an icon from `web/app/ui/icons.tsx`.
4. Put its styles in the pane folder's CSS, built only from `tokens.css`
   variables. No hex values, no new radii.
5. Use the shared primitives (`Panel`, `ActionRow`, `Tag`, `Stat`, `Meter`,
   `StatusDot`, `EmptyState`) instead of new ones when they fit.
6. Add a test next to the pane for anything that is not plain rendering.

## The one rule

Panes render the types in `web/shared/types.ts` and nothing else. No pane reads
`~/.foreman`, an OpenCode session or a Claude transcript, and no pane parses
raw text into meaning: the server does that in `web/server/parse/` and sends
`Action`, `Builder`, `Plan`, `Usage` and `Snapshot`. If a pane needs a field
that the contract does not have, ask the architect for a change to
`shared/types.ts` and let the server fill it. Never widen a pane's reach.
