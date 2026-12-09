# foreman

Opus (Claude Code) plans. DeepSeek (OpenCode) builds. Foreman is the bridge between them.

```
You → Claude Code, agent "architect" (Opus, no edit tools)
        │ foreman MCP, planner side: delegate / wait_any / answer / result / diff / reply / merge
        ▼
      ~/.foreman  (task files, inbox, log.jsonl)
        ▲
        │ foreman MCP, builder side: ask_architect / wait_answer / report_progress / claim_files / done
OpenCode builders (DeepSeek V4.1 Flash via OpenRouter), one git worktree each
```

## Use it
- Desktop app (Code tab): open a session in a git repo and type `/foreman <what to build>`. The Foreman dashboard pane opens and edits are blocked until `/foreman-off`.
- Terminal: `claude --agent architect`, and `foreman tail` in a second terminal for the live talk.
- In the OpenCode app, sessions named `foreman <id>: …` show each builder's raw steps.

## Web dashboard

A local web app for watching and steering the whole board: the plan, the builders, Opus, diffs and usage. It installs as a PWA, so it can live in the Dock.

```
npm run web            # build if stale, serve, open the browser
foreman-web            # the same, when the package is linked
npm run web -- --no-open
```

It builds `web/dist` when it is missing or older than the app source, then serves it on http://127.0.0.1:4319/ (`PORT` changes the port). If a dashboard already answers on that port, it just opens the tab.

Start at login, as a macOS launch agent:

```
npm run web -- --install-login-item     # write ~/Library/LaunchAgents/com.foreman.web.plist and start it
npm run web -- --restart-login-item     # stop the job and start it again (launchctl kickstart -k)
npm run web -- --login-item-status      # plist, launchctl job, and is the server answering
npm run web -- --uninstall-login-item   # bootout and delete the plist: stopped for good
```

The login item runs the server with `--no-open`, so login starts the server but opens no tab; `npm run web` still opens the browser, since the server is already running. The job comes back after any exit, a crash or a SIGTERM included, and launchd waits 10 seconds between restarts so a crash loop cannot spin. Only `--uninstall-login-item` stops it for good. After a code change, `--restart-login-item` puts the new code in charge.

Output goes to `~/.foreman/web.log`, and every shutdown leaves a timestamped line there: the signal and its sender when Node can see it (it usually cannot, so the line says `sender unknown` and names the parent process), or the exception, its stack and a non-zero exit. The server starts the OpenCode service when it is needed, and stops it after the idle time only if the server started it.

Projects under `~/Documents`, `~/Desktop` or `~/Downloads` need macOS's permission for background processes. When it is refused, the server still starts: the project shows without a branch and one line lands in `~/.foreman/web.log`, `foreman web: macOS blocked access to …`. `npm run web -- --login-item-status` prints that line; allow the node binary in System Settings › Privacy & Security › Files and Folders (or Full Disk Access) to end it.

Panes, one line each:

- **Dashboard** — what needs you now: builder questions, Opus permission cards, the plan, the builder cards.
- **Opus** — chat with Opus, its status and usage, the session list.
- **Builders** — one card per task, and a detail page with the steps and test output.
- **Talk** — everything Opus, the builders and you said, in one timeline with filters.
- **Diffs** — the unified diff of a task, file by file.
- **Usage** — tokens, cost and speed for the builders and for Opus.

Opus in the dashboard is headless Claude Code on your Claude subscription, with one resumable session per project. A tool that is not pre-allowed becomes an Allow / Deny card. Edit, Write and NotebookEdit are always blocked.

Data lives in `~/.foreman` (tasks, inbox, `log.jsonl`) and in `~/.foreman/opus` (Opus sessions). The server reads those files; the browser only talks to the server.

It listens on 127.0.0.1 only, so it is never reachable from the network.

Planner tools: `plan`, `plan_step` (steps also move by themselves), `delegate`, `delegate_batch` (keys, `after` dependencies, `common_spec`, automatic queue, placeholder check), `board`, `wait_any` (questions, DONE, STOPPED, STALLED), `answer`, `status`, `result` (worktree path, artifacts, unlisted files, test output), `diff`, `reply` (queued while a builder is still running), `note` (reaches a running builder before its next step), `reopen` (another round on a merged task, same session), `merge` (many, tests after each, optional squash), `discard`, `stop` (interrupts the session, kills leftover background jobs, keeps the work).

Builder tools: `ask_architect`, `wait_answer`, `report_progress`, `claim_files`, `done` (with `artifacts`).

## Parts
- `src/server.js` — MCP server. `planner` and `builder` roles.
- `src/core.js` — shared file state, OpenCode launcher, git worktrees, file claims.
- `src/tail.js` — `foreman tail` / `foreman status` (linked at `~/.local/bin/foreman`).
- `src/web.js` — `foreman web`: build the dashboard if stale, serve it, open it.
- `src/snapshot.js` — JSON data for the dashboard.
- `plugin/foreman-dash/` — the dashboard plugin and edit guard (see its README).
- `~/.claude/agents/architect.md` — Opus's rules.
- `~/.config/opencode/agent/builder.md`, `scout.md` — DeepSeek's rules (when to ask, when to decide).

## Settings (environment variables for the planner MCP)
- `FOREMAN_MODEL` — default `opencode-go/deepseek-v4.1-flash` (DeepSeek V4.1 Flash 1017 on the OpenCode Go subscription)
- `FOREMAN_MAX_PARALLEL` — no limit by default; set a positive number to cap parallel builders
- `FOREMAN_OPENCODE` — path to `opencode-cli` (default: newest copy inside the OpenCode desktop app)
- `FOREMAN_HOME` — default `~/.foreman`
- `FOREMAN_STALL_MIN` — minutes without a new builder step before wait_any reports STALLED (default 5)

## Notes
- Builders work from the last commit. Uncommitted changes in your checkout are not visible to them.
- A builder question waits up to 20 minutes for Opus. After that the builder uses its own default and reports it in `done`.
- The OpenCode CLI is resolved again on every builder run, so an app update does not leave a running planner pointing at a deleted binary. Set `FOREMAN_OPENCODE` only to override it.
- After you change agent files or the OpenCode MCP config, run `opencode-cli service restart`.
