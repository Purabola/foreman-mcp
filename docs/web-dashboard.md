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
npm run web -- --restart-login-item     # kickstart -k: stop the job and start it again
npm run web -- --login-item-status      # plist present? job loaded? server answering?
npm run web -- --uninstall-login-item   # bootout and delete the plist
```

Install writes `~/Library/LaunchAgents/com.foreman.web.plist`: it runs
`<node> <src/web.js> --no-open` from the repo root, starts at login, and gets
`KeepAlive true`, so launchd restarts the job after any exit: a crash, a clean
exit 0, or a SIGTERM the launcher handled. `ThrottleInterval 10` holds launchd
back for ten seconds between restarts, so a crash loop cannot spin. `bootout`
from `--uninstall-login-item` unloads the job, which is the only thing that
stops it for good. `--restart-login-item` is `launchctl kickstart -k` on the
same job: it stops the running server and starts it again, which is how new
code or a rewritten plist takes over without a logout.

The plist gets `HOME`, `PORT` and a `PATH` that includes node's directory,
Homebrew and `~/.local/bin` (where `claude` lives). All output goes to
`~/.foreman/web.log`.

`<node>` is the stable node, not the versioned one this command happens to run
under: `/opt/homebrew/bin/node` or `/usr/local/bin/node` when that exists and
runs, else `command -v node` from the login shell, else `process.execPath`. A
`brew upgrade node` therefore does not break the login item (the Cellar path it
would otherwise name is deleted by the upgrade).

### Why it went down: the log says

Both processes write a timestamped line when they stop, so a server that went
away and came back is not a mystery:

```
2026-12-09T00:57:40.909Z foreman web server: listening on http://127.0.0.1:64341
2026-12-09T00:57:41.154Z foreman web server: shutting down on SIGTERM: sender unknown (Node does not report it; parent pid 1: /sbin/launchd)
```

- The signal name is always there. The sender is not: Node's listener gets the
  name only, and macOS has no unprivileged call that answers who sent it, so the
  line says `sender unknown` and adds the parent process, the one relation that
  can be named. The launcher prints its own line,
  `foreman web: stopping on SIGTERM (parent pid 1: /sbin/launchd)`, so read the
  two together: launchd stopped the launcher, the launcher stopped the server.
  Parent pid 1 is launchd; a shell or `node src/web.js` as the parent means a
  person or the launcher did it.
- An uncaught exception or an unhandled rejection writes its message and stack
  and exits 1: the `Error` and its frames, or the plain value for a rejection
  that is not an `Error`.
- A failure to start (a busy port, a bad `PORT`) is logged the same way.

The server logs through the file itself, not through its stdout, so the lines
appear even when the process started from a terminal; on a terminal it also
prints them. The launcher writes `foreman web: starting the server on <url>` and
`foreman web: stopping on <signal>` the same way.

The server listens before it reads project data, and every git call has a
timeout that kills it: macOS privacy protection can make a child process hang
forever inside `~/Documents`, `~/Desktop` or `~/Downloads` until the folder is
allowed. A project in one of those folders shows with `branch` null and does not
hold up the dashboard; one line per folder goes to `~/.foreman/web.log`:

```
foreman web: macOS blocked access to <path>. Allow it in System Settings >
Privacy & Security > Files and Folders (or Full Disk Access) for <node path>.
```

`--login-item-status` prints that line when the server does not answer, and
suggests `--restart-login-item` when there is none. The snapshot has no field for
it, so it stays in the log.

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

The parsed value is `Builder.live` (`BuilderLive` in `shared/types.ts`): a phase,
the tool name and short command/path, and `since`. An OpenCode builder uses
`thinking` and `tool`; Opus also uses `writing` while a tool call's input
streams, with `bytes` (`docs/opus-headless.md`). The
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

## The builder context window: 400k, not 1M

DeepSeek V4.1 Flash on OpenCode Go has a ~1M context window, and OpenCode only
compacts automatically near 850k (`compactionTrigger` in its context usage).
A builder that reads a lot of code would carry that whole window. Foreman caps
it at 400k, `FOREMAN_BUILDER_CONTEXT` to change it (0 or less turns the cap off).

How the cap reaches the run, checked against OpenCode v2.4.6 (the version in
`~/Library/Application Support/ai.opencode.desktop/cli`):

- `OPENCODE_CONFIG` and `OPENCODE_CONFIG_CONTENT` are read by the **background
  service** when it starts (`opencode serve`, the config record has
  `file`/`content` from those variables). A `run` client's env cannot change
  them, so they cannot be used per run.
- The service resolves config **per directory**, and a project-level
  `opencode.json` in that directory is one of its sources. `debug config` lists
  it as an extra document within a second or two, and `GET /api/model` for that
  directory then reports the new limit.

So `applyBuilderContextCap` in `src/core.js` (called from `runBuilder` on every
run) writes this in the builder's worktree:

```json
{ "providers": { "opencode-go": { "models": { "deepseek-v4.1-flash": {
  "limit": { "context": 400000 } } } } } }
```

Only `limit` is set, so every other setting still comes from the user's
`~/.config/opencode/opencode.json`, which is never edited. The provider and model
ids come from `FOREMAN_MODEL` (`<provider>/<model>`).

- The file is added to the checkout's git exclude
  (`git rev-parse --git-path info/exclude`), so `commitWorktree`'s `git add -A`
  never stages it and no commit can carry it.
- Scout tasks run in your main checkout, which foreman leaves untouched: they
  are read-only and short, so they run uncapped. The log says nothing for them.
- A project that already has its own tracked `opencode.json` (or `opencode.jsonc`)
  keeps it: the cap is skipped and the log line says why, because editing it
  would end up in the task's commit.
- The worktree is fresh for each task, so nothing has to be cleaned up: merge
  and discard delete the worktree.

Measured with a real one-word builder run in a capped worktree
(`GET /api/experimental/session/{id}/context/usage`):

```
window.measured          9943
window.limit             400000
window.compactionTrigger 340000   (reserve 60000, 15% of the limit)
```

`ContextPanel` needed no change: `parseContext` already reads `window.limit` and
`window.compactionTrigger` from the service, so it shows 400k and 340k.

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
