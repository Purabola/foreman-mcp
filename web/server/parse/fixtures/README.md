# Parser fixtures

Trimmed copies of real foreman data. Nothing here is generated: every line is
a real line from `~/.foreman`, with long strings cut and a few long fields
dropped. No credential, key or password appears in these files.

- `events.jsonl`: one builder's OpenCode stream (`opencode run --format json`),
  made of a contiguous block from a real task plus one recorded line for every
  other tool type found across all `~/.foreman/tasks/*/events.jsonl` files:
  `shell`, `execute`, `read`, `edit`, `write`, `grep`, and one failed `shell`
  call. Outputs are cut to 2 KB (tail kept, head dropped).
- `log.jsonl`: one real line for every `kind` that exists in
  `~/.foreman/log.jsonl`: spec, question, answer, reply, note, progress, done,
  start, plan, plan_step, merged, discarded, stopped, stalled, claim. The
  `default` kind (nobody answered a question) has never fired in the recorded
  log, so tests cover it with an inline sample.

The parsers take these files as text only; reading them is the tests' job.
