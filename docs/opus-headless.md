# Running Opus through headless Claude Code (spike results, 2026-12-08)

Tested with Claude Code 2.1.330 on this Mac. These facts hold for the web server's Opus session manager.

## Start command

```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --thinking-display summarized \
  --model <model> --effort <low|medium|high|xhigh|max> \
  [--permission-mode auto] \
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
     "enabledPlugins": {
       "<every key of enabledPlugins in ~/.claude/settings.json>": false,
       "<name of each account-synced plugin>@synced": false
     },
     "disableBundledSkills": true,
     "skillOverrides": { "<skill name>": "off" },
     "env": { "ANTHROPIC_BASE_URL": "https://api.anthropic.com", "...": "see Subscription" }
   }
   ```

   Every skill folder under `~/.claude/skills` (and `~/.agents/skills` when it
   exists) is turned off, minus the keep list, and so is every skill of the
   claude.ai account bundle in `~/.claude/skills/synced/<account>/<skill>` (its
   skills answer to their bare name). Account plugins synced into
   `~/.claude/plugins/synced/<account>/` are turned off as `<name>@synced`, with
   the name read from their `.claude-plugin/plugin.json`; they only appear once
   the session is signed in, which is exactly when the subscription fix below
   starts working. `disableBundledSkills` does not cover the skills that ship
   inside builtin plugins, so `design`, `doctor` and `plugin-authoring` are named
   too. Both files are rewritten on every spawn, so a changed settings file is
   picked up.
3. An allowlisted environment (below).

Measured with the manager on this machine (one real turn through
`createOpusManager`, parent env with no `ANTHROPIC_*` at all):

| | plain claude | slim spawn |
| --- | --- | --- |
| skills | ~80 | 4 (the keep list) |
| user plugins | effortless, trawl, ... | none (`false`) |
| account plugins | every synced one | none (`<name>@synced`: false) |
| MCP servers | every server in `~/.claude.json` | 2, both `connected` |
| tools | 44 | 27 |

The `SessionStart` hook still fires: the stream carries
`{"type":"system","subtype":"hook_started","hook_name":"SessionStart:startup"}`
followed by `hook_response` with the shared-memory context.

Tools on 2.1.330 now: `Bash, Glob, Grep, Read, Skill, ToolSearch, WebFetch,
WebSearch` plus the `mcp__foreman__*` and `mcp__shared-memory__*` tools. The tool
names Opus never uses are disallowed, including the version-specific
`TaskCreate/TaskGet/TaskList/TaskUpdate`, `EnterPlanMode/ExitPlanMode` and the
Claude Projects pair `SendToProject/SendToProjectContext` (the last two only
exist in a signed-in session).

## Environment and the subscription

A parent Claude Desktop app leaks `CLAUDE_CODE_PLUGIN_DIRS`, `CLAUDE_CODE_*` and
session variables into every child; `CLAUDE_CODE_PLUGIN_DIRS` alone adds a
plugin to the session. The child therefore gets only:

`HOME, PATH, USER, LOGNAME, SHELL, LANG, LC_ALL, TMPDIR, TERM`, every
`FOREMAN_*` variable of the parent, the Anthropic values below, and whatever the
caller passes for tests.

`~/.claude/settings.json` may route Claude Code to a local model: on this machine
its `env` block sets `ANTHROPIC_BASE_URL=http://127.0.0.1:8102`,
`ANTHROPIC_MODEL`, an API key and a token, plus
`CLAUDE_CODE_MAX_CONTEXT_TOKENS=65536`. Opus must not use any of that. The
generated `--settings` file and the child env both carry the same override, and a
settings file wins over the user's:

```
ANTHROPIC_BASE_URL=https://api.anthropic.com
ANTHROPIC_API_KEY=
ANTHROPIC_AUTH_TOKEN=
ANTHROPIC_MODEL=
CLAUDE_CODE_MAX_CONTEXT_TOKENS=
```

Empty values clear the setting, so claude falls back to its own login (the
desktop app's OAuth, which lives in the macOS keychain) and to the model's real
context window. Do not edit the user's settings file itself.

Confirmed with a launchd-shaped probe (no `ANTHROPIC_*` in the parent env):

- reply `ok`, `model: claude-opus-5-5`, `effort: high`;
- init line: `apiKeySource: "none"`, `served_by_anthropic: true` — the
  subscription, not an API key;
- `rate_limit_event` windows present (`five_hour` 0.15, `seven_day` 0.26 in that
  run), so it is the subscription quota that pays;
- `result.modelUsage["claude-opus-5-5"]`: `contextWindow: 1000000`,
  `maxOutputTokens: 128000`, `provider: "firstParty"`;
- first call of a fresh session: `input_tokens: 2`,
  `cache_read_input_tokens: 9658`, `cache_creation_input_tokens: 2581` =
  **12,241 tokens**, against about 38k before. A cold prompt cache writes all
  ~12k as cache creation.

## Model, effort and permission mode

`--model`, `--effort` and the permission mode are per project, saved in
`~/.foreman/opus/<projectKey>.json` together with the current session
(`{ current, sessions, model, effort, permissionMode }`), default
`claude-opus-5-5` at `high` with `permissionMode: "auto"`. A settings change on
a live process either restarts it at once (idle) or after the turn ends
(running); the next message resumes the same session id, so the prompt cache and
the history survive. `POST /api/opus/:project/settings` checks the ids against
`OPUS_MODELS`, `OPUS_EFFORTS` and `OPUS_PERMISSION_MODES` (400 otherwise).

## Permission mode

`--permission-mode <mode>` on 2.1.330 offers `acceptEdits`, `auto`,
`bypassPermissions`, `manual`, `dontAsk` and `plan`. The dashboard exposes two,
as Auto / Ask:

- `auto` passes `--permission-mode auto`: safe actions run without a permission
  card, risky ones still stop. Probed headless with `-p` and our generated
  `--settings` (env without `ANTHROPIC_*`): init reports
  `permissionMode: "auto"`, a Bash call ran with no prompt, and `apiKeySource`
  stayed `"none"`.
- `manual` passes no flag, which is exactly the behaviour before the setting
  existed: the allow list passes read-only tools and every other call asks.

Both modes keep `--permission-prompt-tool stdio`, `--allowedTools` and
`--disallowedTools`, so an action that auto mode escalates still arrives as a
card. Without `--permission-prompt-tool stdio` the request is denied silently.

## Thinking

Thinking blocks normally arrive with an empty `thinking` string (only the
signature), which made Opus's reasoning invisible in the dashboard.
`--thinking-display summarized` fixes it: the `thinking_delta` stream events
carry the summary text, and the final assistant message's thinking block holds
the same text. The `showThinkingSummaries` setting alone did not.

The manager records the receive times of each thinking block's
`content_block_start` and `content_block_stop` (by block index) and writes
`thinkingTimes: [{ index, start, end }]` on the assistant line it stores, next
to `tStart`/`tFirst`. `parse/claude.ts` turns each thinking block into a
`thinking` Action with `durationMs` and the full summary as `output`, so the
pane shows a collapsed `Thought for 7s` row that expands to the text. An empty
block is kept only when it has a timing; an old line with neither text nor
timing is left out.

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

Confirmed on 2.1.330 with a real turn through the manager: a 69-byte red 1x1
PNG sent as this block plus the text block came back with the one-word answer
"Red", and the turn counted ~12.4k tokens on the first call. A malformed block is
rejected before any model request. Files must sit inside a directory the child
can see: `--add-dir ~/.foreman/attachments` plus the pre-allowed `Read(...)`
rule. `image/png`, `image/jpeg`, `image/gif` and `image/webp` are the types the
API accepts inline.

## Messages out (stdout), the ones that matter

- `{"type":"system","subtype":"init", "session_id", "model", "tools", "skills", "plugins", "mcp_servers", ...}`
  `mcp_servers` is a list of `{name, status, source}`; a connected server has
  `status: "connected"`. `skills` is the list of usable skill names, `plugins`
  the loaded plugins with their `source`.
- `{"type":"assistant","message":{"content":[{type:"text"|"thinking"|"tool_use", ...}], "usage":{...}}}`
- `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content","is_error"}]}}`
- `{"type":"stream_event", ...}` partial deltas (with `--include-partial-messages`); `content_block_start` / `content_block_stop` mark each block's edges, which is how the manager times thinking blocks
- `{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger","pre_tokens","post_tokens"}, ...}`
  one per compaction. `compact_metadata` is always present; the SDK drops a
  boundary frame without it.
- `{"type":"rate_limit_event", ...}`
- `{"type":"result","subtype":"success","result","total_cost_usd","usage":{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}}` at the end of each turn
- `{"type":"stream_event","event":{"type":"message_delta","usage":{...}}}` the
  message's usage, final by the time `message_stop` arrives
- Other `system` subtypes (`hook_started`, `hook_response`, `ui_status`,
  `ui_invalidate`, `task_summary`, `post_turn_summary`, `api_retry`...) can be
  ignored. `api_retry` is useful when a session seems stuck: it repeats up to
  10 times with growing delays.

## One API message, several assistant lines (2.1.330)

The assistant line is written **per content block**: one line per block, all
with the same `message.id`, and `stop_reason` is `null` on every one of them
(the last line of a turn is a `result` line, not an assistant line with a stop
reason). A real session had 195 assistant lines, 85 message ids and not one
`stop_reason`. Two consequences for the parser:

- **Usage is repeated, and its `output_tokens` is the `message_start`
  placeholder.** Every line of a message repeats the same usage (2-74 output
  tokens, also on a 67 KB `delegate_batch` that streamed for four minutes), while
  the turn's `result` line carries the turn's real usage (117k output for that
  turn). So the manager writes the exact per-message usage from `message_delta`
  as its own line, at `message_stop`:

  ```json
  {"type":"message_usage","id":"msg_011Chq...","usage":{"input_tokens":2,"output_tokens":2400,"cache_read_input_tokens":30000,"cache_creation_input_tokens":1000},"t":1796771677149}
  ```

  `parse/claude.ts` counts a message from that record when it has one (a line
  with a `stop_reason` is the same thing for CLI versions that send whole
  messages). A split message with neither is counted from the turn's `result`
  line, once, so a token is never counted twice. Generation time is always per
  message: its `tFirst` to the receive time of its last line, capped at 120 s.
  An older file without the records still gets a speed from the `result` lines
  and the summed message times (150.8 tok/s on the real file, output tokens
  matching `result.usage`).
- **A tool result can arrive between the lines of one message.** Parallel tool
  calls answer the same message block by block, so the file reads assistant,
  user (`tool_result`), assistant, same `message.id`. Only a different message
  id, the `message_usage` record, a `result` line or a new process end a
  message; a `user` line does not. (Ending one there counted a message's
  generation time twice.)
- Blocks are identified by their position in the whole message, not by their
  type: a message can hold two `thinking` blocks, and keying them by type made
  the second overwrite the first (7 such messages in the real file).

## Live state while a message streams

`OpusState.live` follows the stream events, so the pane can show what is
happening during a call that takes minutes:

- `content_block_start` with a `thinking` block: `{phase: "thinking", since}`.
- `content_block_start` with a `tool_use` block: `{phase: "writing", tool, bytes: 0, since}`,
  and each `input_json_delta` adds the length of its `partial_json` to `bytes`.
  The live state is sent at most once a second, not once per fragment. Foreman
  tools read as `foreman.delegate_batch`, not `mcp__foreman__delegate_batch`.
- `content_block_stop` of that block: `{phase: "tool", tool, since}` (the input
  is complete, the tool runs next); the assistant line then adds the title
  (`title` is the command, path or pattern) as before.

A `delegate_batch` call once streamed 67 KB over four minutes with no status at
all; that is the case this covers.

## Context diagnostics

`OpusState.context` is built from the stream:

- `used` = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
  of the last complete model call.
- `startupTokens` = the same sum for the first complete call after the current
  process's init line. The session file keeps every init line, so a resumed
  process measures its own startup cost.
- `limit` = `contextWindow` from the `result.modelUsage` entry of the model in
  use (1,000,000 for `claude-opus-5-5` once signed in). The table in
  `web/server/opus.ts` is only the fallback for a session that has not answered
  yet; the init line does not report a window.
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
