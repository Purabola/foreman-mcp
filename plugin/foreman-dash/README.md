# foreman-dash

A Claude Code plugin for the foreman workflow (Opus plans, DeepSeek builders write the code).

- **Dashboard pane.** Opens by itself when `/foreman` starts. Shows the number of working, asking, queued, review-ready and stopped builders, the plan checklist, each builder's status and token use, and the latest talk.
- **Tabs.** Plan (each step with its tasks), Builders (grouped by state; Details shows one builder's steps, questions to Opus, result, spec and token breakdown), Diffs (real diffs per task), Talk (every message between Opus and the builders), Usage (input, output, reasoning, cache tokens and cost for this project, today and this month).
- **Safe actions.** Stop a builder, open the OpenCode app.
- **Edit guard.** While foreman mode is on, the Edit, Write and NotebookEdit tools are blocked for Opus and its subagents. Shell commands always run, so housekeeping and checks work; the foreman skill tells Opus not to write code through the shell.

Commands: `/foreman-dash` opens the pane, `/foreman-off` leaves foreman mode.

It reads data with `node ../../src/snapshot.js`. It is loaded in every session through `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`. Tests: `claude plugin test .`
