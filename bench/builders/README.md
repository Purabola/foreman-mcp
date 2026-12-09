# Builder bench

The builder bench compares two builder models on short foreman build tasks. Each run is one normal foreman build task: the same builder agent, rules, skills, checklist and git worktree. No Opus planner runs. Each task has one fixed spec, so both models get the same input.

| key | FOREMAN_MODEL |
|---|---|
| `deepseek` | `deepseek/deepseek-flash` |
| `ember` | `meta/muse-ember-1.1` |

Foreman adds the `#high` variant itself. `CONTRACT.md` defines the task layout and the hidden checks.

## How to run

All commands run from the repo root. The default root is `~/foreman-bench/builders`. Use `--root <dir>` (or `BENCH_BUILDERS_ROOT`) to change it.

1. Check one run without starting anything:

   ```sh
   node bench/builders/run.mjs --task usage-pane --model ember --dry-run
   ```

   This prints the run folder, the project setup, the foreman task fields, the env and the cap. It creates no files and starts no task.

2. Do one real run (this calls the model and costs money):

   ```sh
   node bench/builders/run.mjs --task usage-pane --model deepseek --rep 1
   ```

3. Do the full matrix. First check the plan with `--dry-run`:

   ```sh
   node bench/builders/matrix.mjs --dry-run
   node bench/builders/matrix.mjs --reps 2 --parallel 4
   ```

   Options: `--tasks a,b` (default: every task folder with a task.json), `--models deepseek,ember`, `--reps 2`, `--parallel 4`, `--allow-peak`.

4. Judge the pairs:

   ```sh
   node bench/builders/judge.mjs --dry-run
   node bench/builders/judge.mjs
   ```

5. Write the report:

   ```sh
   node bench/builders/report.mjs
   ```

Run the harness tests with `node --test bench/builders/test/`. The tests use a fake OpenCode (`test/fixtures/fake-opencode.mjs`), a stub judge (`test/fixtures/stub-claude.mjs`) and a fixture task (`test/fixtures/tasks/tiny`). They make no model calls.

## What a run does

`run.mjs` sets `FOREMAN_MODEL` from `--model` before it imports `src/core.js`. It keeps your real `FOREMAN_HOME`, so the dashboard shows the runs.

1. It makes `<root>/runs/<YYYYMMDD-HHMMSS>-<task>-<model>-r<rep>/project/`. This is a copy of `tasks/<task>/start/` only. It never copies `reference/` or `hidden/`. Then it runs `git init -b main` and makes one commit, "start".
2. Dependencies: the harness runs task.json `install` once per task and lock file, in `<root>/cache/<task>/<hash>/`. Then it clones each installed `node_modules` folder into the project (APFS copy-on-write, so the clone is fast and uses no extra disk) and git-excludes it. The harness does not use a symlink, because foreman only links real `node_modules` folders into its worktrees. `.build/`, `.swiftpm/` and `.DS_Store` are git-excluded too.
3. It creates the foreman task from task.json and spec.md (mode build, kind, skills, files, test_cmd, and `visual_review` / `review_states` if task.json has them). Then it starts the task with `C.startTask`.
4. Every 2 s it settles its own task. It answers each builder question with "No architect is available in this run: use your default and say so in risks." The run ends when the task is done, stopped or failed. It also ends at the cap, max(20, 3 x expectedMinutes) minutes. At the cap the harness stops the task and sets `capHit`.
5. After the end it commits the worktree, saves `diff.patch` (base..branch), runs `hidden/run.mjs` on the worktree (4 min limit; output in `hidden.json`, `hidden.log` and `shots/`) and runs the task's `test_cmd` in the worktree (3 min limit, `test.log`). Then it writes `result.json`.

This process never calls `C.sweepExits()` or `C.scheduleQueue()`. Those functions act on every task in the foreman home. With `FOREMAN_MODEL` pinned here, they would start or restart your own tasks on the bench model. The harness settles only its own task and that task's visual-review critics. Another foreman process (a planner session, the dashboard) can still settle a bench task. If that process restarts the builder, the new run uses that process's model. `result.json` records every builder and critic run's model in `routes`, and lists runs on another model in `foreignRuns`.

Ctrl-C (or SIGTERM) stops the foreman task. The run then writes no `result.json`, so a matrix resume runs it again.

A `ui` task gets foreman's visual review loop by default. A critic on the same pinned model checks the builder's screenshots, for up to 3 rounds. Its time counts in the wall time. Its tokens and cost are in `metrics.critic` and in `metrics.total`. To switch the loop off, set `"visual_review": false` in task.json.

## Matrix order, resume and peak hours

- Order: reps come first, then tasks, then models. The model order rotates with the task index and the rep, so the model that goes first changes per task and per rep. Example: `a:deepseek:1, a:ember:1, b:ember:1, b:deepseek:1, a:ember:2, ...`.
- Resume: the matrix skips a combination that already has a `result.json`. It checks again just before each job starts.
- DeepSeek peak hours (`isDeepseekPeak()` in core.js, Monday to Friday 01:00-04:00 and 06:00-10:00 UTC): deepseek jobs wait and ember jobs go on. The matrix prints the time the peak ends. When only deepseek jobs are left, it checks again every minute. `--allow-peak` runs them anyway.
- `<root>/matrix.json` holds the plan and each job's status (`skipped`, `queued`, `waiting-peak`, `running`, `done`, `failed`). Each child's output is in `<root>/logs/`.

## Judge

The judge covers tasks whose task.json `judge` is `"visual"` or `"code"`. It pairs deepseek rep i with ember rep i. Both runs need a `result.json`.

- Blind: the screenshots (visual) or diffs (code) are copied into a temp folder as `A/` and `B/`. The A/B labels are random. The prompt never names a model or a run. In diffs, the model names, run ids, task ids and run paths are replaced with `[redacted]`.
- Opus runs through `claude -p` (`claude-opus-5-5`, effort high) with only the Read tool, no MCP servers and no plugins or skills (the same strict setup as `bench/lib/grade/judge.mjs`).
- Rubric, scored 1-10 per side: correctness against the spec, edge cases, quality (code quality, or visual quality for visual tasks) and completeness. The judge also gives a preferred side and short notes.
- Each pair runs twice, with A and B swapped. A pair has a winner only when both orders prefer the same model. In all other cases it is a tie.
- Output: `<root>/judge/<task>-r<i>.json`. The judge keeps an existing file unless you give `--force`. `BENCH_JUDGE_CMD` replaces `claude` with a stub command.

## Metrics

`result.json` has these fields. The report shows the mean over reps and each rep, per task and model, plus totals per model.

| metric | meaning |
|---|---|
| wall min | Time from the task start (`meta.started`) to the moment the harness saw the task end. Polls are 2 s apart, so it is accurate to about 2 s. It includes visual-review rounds. |
| cost | USD, the sum of `cost` over the `step_finish` events of the builder and its critics. It is what OpenCode reports. A provider that reports $0 shows $0. |
| tok in | input + cacheRead tokens, summed over `step_finish` events. `result.json` keeps all five counts (input, output, reasoning, cacheRead, cacheWrite). |
| tok out | output + reasoning tokens. |
| out tok/min | (output + reasoning) / wall min. This is the generation speed over the whole run, tool time included. |
| steps | The count of `step_finish` events (model turns). |
| tool calls | The count of `tool_use` events. `metrics.toolsByName` splits them per tool. `toolSeconds` is the total tool time. |
| tool errors | The `tool_use` events with `state.status` "error". |
| questions | The builder's `ask_architect` questions. The harness answered each one with the fixed text. The questions are in `questions.items`. |
| watchdog kills | foreman's long-command watchdog kills for this task (`log.jsonl` kind "killed"). |
| stray files | Files that changed in `project/` outside `.foreman/` (git status with ignored files, minus the dependency folders and anything there right after setup). A builder must write only in its worktree. |
| hidden pass | passed / total of `hidden/run.mjs`. When the hidden checks could not run (no worktree, timeout, no result), the run scores 0. Per-group counts and failed checks are in `hidden`. |
| own tests | Whether the task's `test_cmd` passed in the worktree after the run (exit 0 within 3 min). The report shows passes/runs. |
| test files | Test files the builder added, modified or deleted (from `git diff --name-status`). |
| judge W/T/L | Judge wins, ties and losses for the model on the task. |
| capped | The number of runs that hit the cap. |

`result.json` also holds the task id, the timestamps (`createdAt`, `startedAt`, `endedAt`), `capHit`, the end state and stop reason, the worktree and branch, the changed files, the review outcome for visual tasks, and the builder's done summary and risks.
