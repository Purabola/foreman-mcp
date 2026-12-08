# Running Opus through headless Claude Code (spike results, 2026-12-08)

Tested with Claude Code 2.1.330 on this Mac. These facts hold for the web server's Opus session manager.

## Start command

```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages \
  --model <model> --effort <low|medium|high|xhigh|max> \
  --permission-prompts host --permission-prompt-tool stdio \
  --strict-mcp-config --mcp-config ~/.foreman/opus/mcp.json \
  --settings ~/.foreman/opus/settings.json \
  --add-dir ~/.foreman/attachments \
  --disallowedTools <list> --allowedTools <list> \
  --append-system-prompt "<the orchestrator prompt>" \
  [--resume <session_id>]
```

Run it with `cwd` set to the project root. Keep the process alive between messages: write one JSON line per user message to stdin.

## Slim startup

A plain `claude` on this machine loads ~80 skills, every user plugin, the bundled plugin skills and every MCP server in `~/.claude.json`; the first call of such a session is about 38k input tokens. The manager keeps only:

- the `foreman` and `shared-memory` MCP servers,
- the user's `~/.claude/CLAUDE.md` and hooks (no `--bare`),
- the skills `foreman`, `antialgorithm`, `antislop-design`, `ste80-humanizer`
  (`FOREMAN_OPUS_SKILLS`, a comma list, overrides this).

It gets there with three pieces:

1. `--strict-mcp-config --mcp-config <file>` limits MCP servers to the file. The
   file is built from `mcpServers` in `~/.claude.json`, keeping only those two.
2. `--settings <file>` turns the rest off:

   ```json
   {
     "enabledPlugins": { "<every key of enabledPlugins in ~/.claude/settings.json>": false },
     "disableBundledSkills": true,
     "skillOverrides": { "<skill name>": "off" }
   }
   ```

   Every skill folder under `~/.claude/skills` (and `~/.agents/skills` when it
   exists) except `synced` is turned off, minus the keep list. `synced` is the
   claude.ai account bundle and is not named. `disableBundledSkills` does not
   cover the skills that ship inside builtin plugins, so `design`, `doctor` and
   `plugin-authoring` are named too. Both files are rewritten on every spawn, so
   a changed settings file is picked up.
3. An allowlisted environment (below). Claude still applies the `env` block of
   `~/.claude/settings.json` itself, so auth, the base URL and limits keep
   working.

Measured with the manager on this machine (one real spawn, init line):

| | plain claude | slim spawn |
| --- | --- | --- |
| skills | ~80 | 4 (the keep list) |
| user plugins | effortless, trawl, ... | none (`false`) |
| MCP servers | every server in `~/.claude.json` | 2, both `connected` |
| tools | 44 | 33 |

The `SessionStart` hook still fires: the stream carries
`{"type":"system","subtype":"hook_started","hook_name":"SessionStart:startup"}`
followed by `hook_response` with the shared-memory context.

Tools on 2.1.330: `Bash, EnterPlanMode, ExitPlanMode, Glob, Grep, Read, Skill,
TaskCreate, TaskGet, TaskList, TaskUpdate, ToolSearch, WebFetch, WebSearch` plus
the `mcp__foreman__*` and `mcp__shared-memory__*` tools. The task tools are
`TaskCreate/TaskGet/TaskList/TaskUpdate` in this version, not `Task/TaskStop`;
the plan-mode pair is left in place because the spec did not name it.

## Environment

A parent Claude Desktop app leaks `CLAUDE_CODE_PLUGIN_DIRS`, `CLAUDE_CODE_*` and
session variables into every child; `CLAUDE_CODE_PLUGIN_DIRS` alone adds a
plugin to the session. The child therefore gets only:

`HOME, PATH, USER, LOGNAME, SHELL, LANG, LC_ALL, TMPDIR, TERM`, every
`FOREMAN_*` variable of the parent, and whatever the caller passes for tests.

## Model and effort

`--model` and `--effort` are per project, saved in
`~/.foreman/opus/<projectKey>.json` together with the current session
(`{ current, sessions, model, effort }`), default `claude-opus-5-5` at `high`.
A settings change on a live process either restarts it at once (idle) or after
the turn ends (running); the next message resumes the same session id, so the
prompt cache and the history survive. `POST /api/opus/:project/settings` checks
the ids against `OPUS_MODELS` and `OPUS_EFFORTS` (400 otherwise).

## Billing

The first `system/init` line reports `apiKeySource: "none"` and `served_by_anthropic: true`. A `rate_limit_event` line carries the subscription windows:

```json
{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{
  "five_hour":{"utilization":0.02,"resetsAt":1796764800},
  "seven_day":{"utilization":0.24,"resetsAt":1796821200}}}}
```

`resetsAt` is epoch seconds. So it runs on the Claude subscription, not an API key. The `result` line's `total_cost_usd` is an API-equivalent estimate only.

## Messages in (stdin)

User message:

```json
{"type":"user","message":{"role":"user","content":"text here"}}
```

With attachments the content is blocks: one `image` block per image, then one
`text` block whose text is the message plus one
`Attached: <absolute path> (<type>, <size>)` line per file. Non-images are
passed by path only.

```json
{"type":"user","message":{"role":"user","content":[
  {"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo..."}},
  {"type":"text","text":"Look at this\nAttached: /Users/me/.foreman/attachments/<key>/<id>-a.png (image/png, 69)"}
]}}
```

Confirmed on 2.1.330: the CLI accepts exactly this shape and goes straight to
the model request; a malformed block is rejected before that. The probe on this
machine could not finish its model call because the base URL from the settings
`env` block (`http://127.0.0.1:8102`) refused the connection, so the token
figures of an image call are not measured here. Files must sit inside a
directory the child can see: `--add-dir ~/.foreman/attachments` plus the
pre-allowed `Read(...)` rule. `image/png`, `image/jpeg`, `image/gif` and
`image/webp` are the types the API accepts inline.

## Messages out (stdout), the ones that matter

- `{"type":"system","subtype":"init", "session_id", "model", "tools", "skills", "plugins", "mcp_servers", ...}`
  `mcp_servers` is a list of `{name, status, source}`; a connected server has
  `status: "connected"`. `skills` is the list of usable skill names, `plugins`
  the loaded plugins with their `source`.
- `{"type":"assistant","message":{"content":[{type:"text"|"thinking"|"tool_use", ...}], "usage":{...}}}`
- `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content","is_error"}]}}`
- `{"type":"stream_event", ...}` partial deltas (with `--include-partial-messages`)
- `{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger","pre_tokens","post_tokens"}, ...}`
  one per compaction. `compact_metadata` is always present; the SDK drops a
  boundary frame without it.
- `{"type":"rate_limit_event", ...}`
- `{"type":"result","subtype":"success","result","total_cost_usd","usage":{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}}` at the end of each turn
- Other `system` subtypes (`hook_started`, `hook_response`, `ui_status`,
  `ui_invalidate`, `task_summary`, `post_turn_summary`, `api_retry`...) can be
  ignored. `api_retry` is useful when a session seems stuck: it repeats up to
  10 times with growing delays.

## Context diagnostics

`OpusState.context` is built from the stream:

- `used` = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
  of the last complete model call.
- `startupTokens` = the same sum for the first complete call after the current
  process's init line. The session file keeps every init line, so a resumed
  process measures its own startup cost.
- `limit` = `CLAUDE_CODE_MAX_CONTEXT_TOKENS` from the `env` block of
  `~/.claude/settings.json` when set, else the model's window from the table in
  `web/server/opus.ts`. The init line does not report a window size.
- `compactions` / `lastCompactAt` count the `compact_boundary` lines.
- `skills`, `mcpServers` (connected only) and `toolCount` come from the last
  init line.

## Permission requests

With `--permission-prompt-tool stdio`, a tool call that needs approval arrives as:

```json
{"type":"control_request","request_id":"73090b84-...","request":{
  "subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash",
  "input":{"command":"touch spike-file.txt","description":"Create empty spike file"},
  "description":"Create empty spike file","permission_suggestions":[...]}}
```

Answer on stdin:

```json
{"type":"control_response","response":{"subtype":"success","request_id":"73090b84-...",
  "response":{"behavior":"deny","message":"Denied from dashboard"}}}
```

For allow: `"response":{"behavior":"allow","updatedInput":<the original input>}`.

Without `--permission-prompt-tool stdio`, the request is denied silently. Both flags are needed.

## Cost of a new session and idle time

A fresh session writes its system prompt to cache on its first call. Resume
sessions instead of starting new ones: the manager keeps the process alive and
resumes the session id after an idle kill.

`FOREMAN_IDLE_MIN` minutes (default 60, `0` turns it off) with no turn running
kills the process. The server does not start Opus on its own: a fresh process
costs a cache write, so the first message starts it.
