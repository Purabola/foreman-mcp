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

Planner tools: `plan`, `plan_step` (steps also move by themselves), `delegate`, `delegate_batch` (keys, `after` dependencies, `common_spec`, automatic queue, placeholder check), `board`, `wait_any` (questions, DONE, STOPPED, STALLED), `answer`, `status`, `result` (worktree path, artifacts, unlisted files, test output), `diff`, `reply` (queued while a builder is still running), `note` (reaches a running builder before its next step), `reopen` (another round on a merged task, same session), `merge` (many, tests after each, optional squash), `discard`, `stop` (interrupts the session, kills leftover background jobs, keeps the work).

Builder tools: `ask_architect`, `wait_answer`, `report_progress`, `claim_files`, `done` (with `artifacts`).

## Parts
- `src/server.js` — MCP server. `planner` and `builder` roles.
- `src/core.js` — shared file state, OpenCode launcher, git worktrees, file claims.
- `src/tail.js` — `foreman tail` / `foreman status` (linked at `~/.local/bin/foreman`).
- `src/snapshot.js` — JSON data for the dashboard.
- `plugin/foreman-dash/` — the dashboard plugin and edit guard (see its README).
- `~/.claude/agents/architect.md` — Opus's rules.
- `~/.config/opencode/agent/builder.md`, `scout.md` — DeepSeek's rules (when to ask, when to decide).

## Settings (environment variables for the planner MCP)
- `FOREMAN_MODEL` — default `openrouter/deepseek/deepseek-v4.1-flash-1017`
- `FOREMAN_MAX_PARALLEL` — no limit by default; set a positive number to cap parallel builders
- `FOREMAN_OPENCODE` — path to `opencode-cli` (default: newest copy inside the OpenCode desktop app)
- `FOREMAN_HOME` — default `~/.foreman`
- `FOREMAN_STALL_MIN` — minutes without a new builder step before wait_any reports STALLED (default 5)

## Notes
- Builders work from the last commit. Uncommitted changes in your checkout are not visible to them.
- A builder question waits up to 20 minutes for Opus. After that the builder uses its own default and reports it in `done`.
- The OpenCode CLI is resolved again on every builder run, so an app update does not leave a running planner pointing at a deleted binary. Set `FOREMAN_OPENCODE` only to override it.
- After you change agent files or the OpenCode MCP config, run `opencode-cli service restart`.
