# Builder bench: contract between the harness and the tasks

Goal: compare two builder models (DeepSeek V4.1 Flash on the DeepSeek API, and Meta Muse Ember 1.1 on the Meta API) on short foreman builder tasks: time, tokens, cost, tool behaviour, hidden-check pass rate, and judged quality. No Opus planner runs here: each task has one fixed builder spec, so both models get identical input. Each run is a normal foreman build task (same builder agent, rules, skills, checklist, git worktree), started directly by the harness.

Models (OpenCode ids; foreman pins one with the env var `FOREMAN_MODEL`, and adds the `#high` variant itself):

| key | FOREMAN_MODEL |
|---|---|
| `deepseek` | `deepseek/deepseek-flash` |
| `ember` | `meta/muse-ember-1.1` |

## Layout

```
bench/builders/
  CONTRACT.md          this file
  run.mjs              one run: --task <name> --model <deepseek|ember> [--rep <n>] [--dry-run] [--root <dir>]
  matrix.mjs           every task x model x rep, interleaved, N at once; refuses DeepSeek runs in DeepSeek peak hours
  judge.mjs            blind A/B judge per task (Opus via `claude -p`), both orders
  report.mjs           summary table (markdown + JSON) from the run folders
  lib/                 harness helpers
  test/                harness tests (node:test, no model calls)
  tasks/<name>/
    task.json          see below
    spec.md            the builder spec, written as a foreman planner would write it
    start/             the starting repo (its files only; the harness copies it and runs `git init`)
    reference/         files that, copied over start/, solve the task (proves the hidden checks)
    hidden/            the hidden checks (never copied into the run's project)
      run.mjs          node hidden/run.mjs --ws <dir> --out <file.json> [--shots <dir>]
```

## task.json

```json
{
  "name": "usage-pane",
  "title": "Usage pane: sortable builder-run table",
  "kind": "ui",
  "skills": ["ui-guidance"],
  "files": ["src/UsagePane.tsx", "src/usage.css"],
  "test_cmd": "npm test",
  "install": "npm ci",
  "judge": "visual",
  "expectedMinutes": 8
}
```

- `kind`, `skills`, `files`, `test_cmd`: passed to foreman's task as a planner would (kind is one of interface, ui, render, logic, wiring, other).
- `install`: command the harness runs once in a cached copy of `start/` (for example `npm ci`, or `swift package resolve`, or `null`). Its dependency folders (node_modules, .build) are what the run's project links or copies; builders must not need network installs.
- `judge`: `"visual"` (the judge compares screenshots), `"code"` (the judge compares the diffs), or `null`.
- `expectedMinutes`: about how long a good builder needs (target 5-10).

## hidden/run.mjs

- `node hidden/run.mjs --ws <project dir> --out <result.json> [--shots <dir>]`.
- Builds what it needs inside `--ws` (for example `npm run build`, `swift build`), then runs its checks black-box or through the API the spec names. It must never modify files under `--ws` except build output.
- Every check has a hard time limit; the whole run finishes in under 3 minutes and never hangs, also against an unsolved or broken project.
- Writes `--out`:

```json
{ "total": 0, "passed": 0, "failed": 0, "passRate": 0, "durationMs": 0,
  "buildOk": true,
  "tests": [{ "id": "", "title": "", "group": "", "status": "passed|failed", "error": null }],
  "shots": ["<abs path>.png"] }
```

- `group` is a short category (for example `parse`, `dst`, `errors`, `layout`, `a11y`).
- With `--shots`, visual tasks save their screenshots there (PNG, fixed viewport) and list them in `shots`.
- Exit 0 whenever it could write the result; a failing check is data, not an error.
- Depends only on node built-ins and packages already installed in the task's `start/` cache or in `bench/node_modules` (playwright is there; use the installed Chrome: `channel: "chrome"`; never download browsers).

## Verification each task must pass

1. `start/` alone: hidden checks run, finish, and mostly fail (the task is not already solved).
2. `start/` + `reference/`: the visible `test_cmd` passes and the hidden checks pass 100%, three runs in a row.
3. The spec names every file, export, CLI flag, test id and output shape the hidden checks read.
