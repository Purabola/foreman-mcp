# foreman plugin for Claude Code

This plugin shows foreman's builders in Claude Code and wakes Opus when the builders need it. The design is in `docs/plugin-design.md`.

## Load it

Add the folder to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "~/code/foreman-mcp/plugin/foreman" } }
```

The plugin runs `/opt/homebrew/bin/node` and the scripts in `~/code/foreman-mcp/src`.

## What it does

- Foreman mode starts when you run `/foreman`, or when the session calls `plan`, `delegate` or `delegate_batch`. The session then owns the project (`snapshot.js own`). The pane opens and `src/watch.js --consume` runs.
- After you run `/foreman-off`, a `plan`, `delegate` or `delegate_batch` call first asks "Turn foreman back on for this session?" in Claude Code's own question dialog (`$.ui.ask`). "Turn on" starts foreman mode. "Keep off" keeps it off, and the plugin does not ask again until the next `/foreman-off`. If nobody answers in 60 seconds, the call goes on with foreman off; the dialog stays open and a later answer still counts. A dismissed dialog keeps foreman off for that call only. The tool call always runs. A session that never ran `/foreman-off` is not asked.
- Each builder event wakes Opus with a `[foreman]` message. Events that arrive within 2 seconds go in one message.
- The plugin keeps the ids of the events that reached Opus in the last 15 minutes (at most 300, in session state, so a reload keeps them). An id counts only after `prompt.submit` takes the message. When the watcher starts, it can print a `replay` line with the events it took in the last 10 minutes. The plugin sends only the events whose ids it does not have, with the text of just those events. If it cannot split the text by event, it sends the whole replay text.
- A system prompt section, "Foreman plugin is active", tells Opus to end its turn after it delegates and not to call `wait_any`.
- Each `delegate_batch` or `delegate` call gets a live card in the chat. The card has a row for each builder, grouped by wave. When all its tasks merge, the card becomes one summary line.
- A product question (`ask_user`) gets an answer card. Your answer goes to the builder (`snapshot.js answer`), and Opus gets a `[foreman]` message with it. On the phone, a question with no choices has a "Use the builder's default (...)" button when the builder gave a default, and the line "Or reply in the chat and Opus passes it on."
- When Opus edits a file directly, a warning line shows in the chat. Nothing is blocked.
- The status line shows the counts by state and the builder cost.
- Notifications come only for a product question, for Opus stopping while a question waits on you, and for a finished plan.
- Other sessions in the same project show a read-only status line. They get no wakes and no cards.
- If another session runs `/foreman` in the project, this session goes read-only, but the builders it started still wake it. When the other session leaves, this session owns the project again.
- After `/clear`, the session claims the project under its new id and keeps the old ids, because the MCP server still stamps new tasks with the id it started with.
- A subagent's `delegate` or `delegate_batch` never wakes the main session: the subagent waits with `wait_any`. When the subagent ends, its open tasks wake the main session.

## Commands

- `/foreman-pane` opens the pane again.
- `/foreman-off` ends foreman mode in this session. The watcher stops, the session gives up the project, the pane closes and the status line clears.

## Check it

```sh
claude plugin validate plugin/foreman
claude plugin test plugin/foreman
```

Use Claude Code 2.1.341 or newer. Older versions do not have `$.process.open` or `prompt.submit` with `wait`. The tests use the watcher lines in `hooks/fixtures.ts`.
