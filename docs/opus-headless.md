# Running Opus through headless Claude Code (spike results, 2026-12-08)

Tested with Claude Code on this Mac. These facts hold for the web server's Opus session manager.

## Start command

```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages \
  --model claude-opus-5-5 \
  --permission-prompts host --permission-prompt-tool stdio \
  --disallowedTools Edit,Write,NotebookEdit \
  --allowedTools "<pre-allowed rules>" \
  [--resume <session_id>]
```

Run it with `cwd` set to the project root. Keep the process alive between messages: write one JSON line per user message to stdin.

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

## Messages out (stdout), the ones that matter

- `{"type":"system","subtype":"init", "session_id", "model", "tools", ...}`
- `{"type":"assistant","message":{"content":[{type:"text"|"thinking"|"tool_use", ...}], "usage":{...}}}`
- `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content","is_error"}]}}`
- `{"type":"stream_event", ...}` partial deltas (with `--include-partial-messages`)
- `{"type":"rate_limit_event", ...}`
- `{"type":"result","subtype":"success","result","total_cost_usd","usage":{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}}` at the end of each turn
- Other `system` subtypes (`hook_started`, `ui_status`, `ui_invalidate`, `task_summary`, `post_turn_summary`...) can be ignored.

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

## Cost of a new session

A fresh session writes about 42k tokens of system prompt to cache on its first call. Resume sessions instead of starting new ones.
