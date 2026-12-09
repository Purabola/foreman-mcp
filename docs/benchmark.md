# Foreman vs Claude Code: benchmark design

Status: design, 2026-12-08. Nothing is built yet.

## The question

For one fixed, mid-size coding job, how does foreman (Opus plans, 3 DeepSeek builders write the code) compare with plain Claude Code (Opus plans, 3 Opus subagents write the code)? Compare on:

- wall time,
- tokens, split into orchestrator (Opus) and builders,
- money at API prices (one shared price table),
- subscription limits used (Claude 5-hour and weekly, OpenCode Go rolling and weekly),
- quality of the result.

The output is one image (`bench/results/report.png`) plus the raw `results.json`.

## Arms

Both arms run headless `claude -p` with stream-json, driven by the same harness, with nobody at the keyboard.

| | F: foreman | C: Claude Code |
|---|---|---|
| Orchestrator | Opus 5.5, effort high | Opus 5.5, effort high |
| Settings | foreman's slim spawn config: 4 skills, foreman MCP only (no shared memory: the vault holds notes about this benchmark), all hooks off, Read denied on `~/AI-Memory`, Anthropic env pinned | the same generated settings and MCP file, with the foreman MCP server swapped out |
| Builders | 3 DeepSeek V4.1 Flash on OpenCode Go (`FOREMAN_MAX_PARALLEL=3`) | up to 3 `general-purpose` subagents through the Task tool (Claude Code 2.1.330 name), inheriting Opus |
| Who edits code | builders only (Opus has no Edit/Write, and its Bash is limited to read-only prefixes in `settings.json`) | orchestrator and subagents (full Bash) |
| Web tools | none | none |
| Questions | builders ask Opus through foreman | subagents report back to Opus |

The prompt is the same task text in both arms. Only a short arm wrapper differs:

- F: "Use foreman. At most 3 builders at once."
- C: "Use up to 3 parallel subagents (Task tool) for implementation. At most 3 at once."

Both wrappers also say: "Work until the visible tests pass and the spec is covered, then stop. Do not ask the user anything." AskUserQuestion is disallowed in both arms.

Claude Code cannot enforce a limit of 3 subagents, so the harness records peak concurrency per run. A run that goes above 3 is flagged in the report, not dropped.

## The task: "Shuttle", a one-player badminton game

The game: one player against a computer opponent, in a browser, rally scoring to 11. The spec is in `bench/task/GAME.md`, and it is the same file in every run.

Why badminton: the shuttlecock is the interesting part. It leaves the racket fast, loses speed hard to quadratic drag, and drops steeply. A model cannot copy that physics from a memorised Pong or tennis game; it has to write it. The rules (in/out lines, service sides, rally scoring) are exact, so a test can check them.

The job splits into 3 parts of similar size, so the 3 builders have real parallel work in both arms:

1. **Engine**: a pure TypeScript module with fixed-timestep physics (gravity, quadratic drag), a seeded RNG, racket contact (clear, drop, smash), line calls, service rules, score.
2. **Art and render**: court, net, players, shuttle and crowd, all drawn in code (SVG or canvas). Hit flash, shuttle trail, a score board.
3. **Play layer**: keyboard input, the opponent AI (3 difficulty levels), synthesised sound with WebAudio (racket hit, smash, floor thud, crowd), and the menu, pause and game-over screens.

The assets are generated, not downloaded. Neither arm has an image or audio model, so all art and sound is code. This is how the benchmark tests asset generation fairly.

Test hook: the spec requires `window.__game` with `seed(n)`, `step(ms)`, `press(key)`, `release(key)` and `state()`. This lets the hidden tests drive the game deterministically.

The starting repo is the same for every run: Vite + TypeScript, dependencies already installed from a cached copy (so neither arm pays for `npm install`), `GAME.md`, and one visible smoke test (`npm test`) that both arms may run.

## Run length: noise against time

Your instinct is right: 60-90 minutes is too long. Target 15-25 minutes for arm C, with a hard cap of 35 minutes per run. At the cap, the harness stops the run and grades what exists.

The trade-off:

- **Fixed overhead weighs more in short runs.** Every run pays for startup, reading the spec and planning. Foreman also pays for writing specs, reviewing and merging. In a 10-minute job that overhead is a large share of the run, so the benchmark would mostly measure overhead. The parallel speed-up of 3 builders only shows when each part takes several minutes.
- **Most of the noise does not shrink with shorter runs.** Run-to-run spread on agent jobs comes from what happens along the way: one bug loop, one wrong turn. A short run can have one too. So the time spread in percent stays about the same.
- **Shorter runs buy more repetitions.** For the same total time, five 20-minute runs give a steadier median than three 35-minute runs (the error of the median falls with the square root of the number of runs).

Plan: 1 pilot run per arm. Then use the pilot times to set the scope. If C finishes in under 10 minutes, turn on the stretch section of `GAME.md` (doubles mode, replays). If it runs over 30 minutes, cut the crowd and the difficulty levels. Then do **5 scored runs per arm** instead of 3. This costs about the same time as 3 long runs and gives better numbers.

## Fairness controls

- Same machine, same Opus model and effort, same generated settings file, same hooks, same global CLAUDE.md.
- **Prompt cache.** Each run adds a unique run id to the system prompt (`--append-system-prompt`). This does not make the cache fully cold: tool definitions come before the system prompt, so a run can still reuse about 10-20k cached tokens from an earlier run. That is small next to a whole run, and interleaving spreads it over both arms. The harness records the cache-read tokens of each run's first call, so the effect is visible.
- **Same nudge rule.** If a run ends its turn before the cap while work is clearly unfinished (the visible smoke test fails, or builders or background subagents are still running), the harness sends one fixed message: "The job is not done yet: <reason>. Keep going until it is." At most 3 nudges per run, in both arms. The nudges are counted in the results.
- **Interleaved order.** Runs go in pairs (one F, one C), and a coin flip sets the order inside each pair. Load on the servers and the time of day then hit both arms equally.
- **One run at a time.** Parallel runs would compete for rate limits and CPU.
- **Limit headroom.** A run does not start while the Claude 5-hour window is above 70%. The values before and after are recorded. If the window resets during a run (the percent falls or the reset time moves), the delta is `null`, the summary says "reset during run" and the run is flagged `window-reset`. The schedule's spread rule ignores a pair that has such a run.
- **Hidden tests stay hidden.** Runs work in `~/foreman-bench/runs/<id>/ws`, outside this repo, and the prompts never mention the suite. Deny rules stop only Claude Code's Read tool, and the DeepSeek builders run outside Claude Code, so during a run the harness also locks with `chmod 000`: `~/.foreman-bench/`, `bench/hidden/`, `bench/reference/`, this doc, `docs/benchmark-prompt.md`, this repo's `.git` (the history holds `bench/`), and every other run folder. It also hides the rest of the bench root (`schedule.json`, `judge/`, `playtest/`, `setup-checks/`, `fixture-report/`, `probe/` and the `*.log` files); the own run folder and `runs/` stay open, because the CLI reads `config/`. `<root>/lock.json` keeps the old modes and is locked itself; the run, the next run or `grade.mjs` restores them (also `node bench/lib/lock.mjs restore`). A run whose locked paths change mode is flagged `lock-tampered`, and any agent text that names a locked path is flagged as a peek for review. The peek scan reads only what the agents sent and got back. It skips text the CLI injected: attachments and request dumps, hook lines, meta user messages, `<system-reminder>` blocks (the global `CLAUDE.md` mentions `~/AI-Memory`) and loaded skill text.
- **Quiet machine.** A run refuses to start (exit 4) while any foreman builder is busy, because foreman's builder limit counts all projects. `--allow-busy` starts anyway and flags the run `busy-machine`.
- **Builder billing.** foreman routes builders to OpenCode Go or the DeepSeek API (dashboard Usage pane, "Builder billing"). Both run DeepSeek V4.1 Flash 1017. `--builder-route go|deepseek` pins one provider for a whole arm F run through `FOREMAN_MODEL`. **Scored runs use `--builder-route deepseek`** (user decision 2026-12-08: the official API measured ~2.4x faster than OpenCode Go, ~275 vs ~110 tok/s, at about $0.20–0.40 per run); without it the builders follow the router, and `run.json` records the route of every builder run (`builderRoutes`).
- **Not covered by the lock:** old foreman task specs in `~/.foreman/tasks` (foreman needs that folder) and Claude Code transcripts in `~/.claude/projects`. Agent text that names either is flagged as a peek (`.foreman/tasks` in arm C only, since arm F's tools use it).
- **Same starting state.** A fresh copy of the starting repo for each run, git-clean, with the same lockfile.

## What is measured, and where it comes from

| Metric | Source |
|---|---|
| Wall time | harness clock, from sending the prompt to the final `result` event. Also: time to the first passing smoke test. |
| Opus tokens (in, out, cache read, cache write) | stream-json `assistant` and `result` events of the orchestrator session |
| C builder tokens | the subagent transcripts in the session folder (`subagents/*.jsonl`; check the exact path in the pilot), cross-checked with `result.modelUsage` |
| F builder tokens | `~/.foreman/tasks/*/events.jsonl` `step_finish` tokens, filtered by the run's project |
| API-equivalent cost | one price table, fixed in `results.json` at the time of the bench: Opus 5.5 rates for all Claude tokens, DeepSeek V4.1 Flash rates (from models.dev) for builder tokens |
| Claude limit used | 5-hour and weekly utilisation from `rate_limit_event`, before and after each run |
| OpenCode Go limit used | rolling and weekly percent from `/api/experimental/usage/limits`, before and after |
| Generation speed | true tok/s, using the same method as the dashboard |
| Process counts | tool calls, builder or subagent count, peak concurrency, builder questions, auto-retries |
| Quality | hidden test pass rate, blind judge score, your own blind playtest score |

Limit resolution: both services report whole percents. One run may move the Claude 5-hour window by only a few points, so treat limit numbers as a rough guide. API-equivalent cost is the precise cost measure. The report shows both, and it says the limit numbers are approximate.

## Quality grading

1. **Hidden tests** (main score). About 25 Playwright checks through `window.__game`: drag makes a clear land shorter than a no-drag throw, a smash beats a clear on speed, line calls on the line, the service side switches correctly, the score ends at 11, the AI returns an easy shot at all levels, the canvas is not blank, a hit creates a WebAudio node, there are no console errors, and the game stays at 60 fps over 10 seconds of play.
2. **Blind judge.** A separate Opus run (not part of either arm) gets each build as "Build A" and "Build B": 4 screenshots and a 20-second scripted play video for each. It scores the look, the readability and how alive the game feels on a 1-10 rubric. The A/B labels are shuffled per pair.
3. **Your playtest.** The harness serves each pair as `/a` and `/b` with no other names. You play both and score them on a short form (1-10 for feel, plus notes). Your labels are revealed only in the report.

Speed only counts if quality holds. The report puts quality next to every speed and cost figure.

## The report image

One image, `report.png`, about 1600×1000:

- **Top line:** the verdict as ratios of foreman against Claude Code, each with its range: time, total API-equivalent cost, Claude limit used, and the hidden-test score.
- **Wall time:** one dot per run, with the median, for each arm.
- **Tokens:** stacked bars. For F: Opus and DeepSeek. For C: Opus orchestrator and Opus subagents. Each bar split into input, output, cache read and cache write.
- **Cost:** API-equivalent dollars per run.
- **Limits:** the Claude 5-hour and weekly points used, and the Go rolling and weekly points used, per arm.
- **Quality:** hidden-test %, judge score and your score.
- **Footnotes:** run count, flagged runs (concurrency above 3, cap reached), the price table and its date.

## Harness parts (to be built)

- `bench/task/`: the starting repo, `GAME.md` and the visible smoke test.
- `bench/hidden/`: the hidden Playwright suite. An install step copies it to `~/.foreman-bench/hidden/`, where grading runs it.
- `bench/reference/`: a reference build of the game, used only to check the hidden suite. The suite must pass at least 95% against it before any scored run.
- `bench/run.mjs <arm>`: makes a fresh workspace, checks limit headroom, records limits before, launches the arm with its wrapper and run id, enforces the 35-minute cap, records limits after, and writes `runs/<id>/raw/`.
- `bench/collect.mjs`: turns raw logs into one `metrics.json` per run.
- `bench/grade.mjs`: runs the hidden suite, records screenshots and video, runs the blind judge, and serves your A/B playtest.
- `bench/report.mjs`: writes `results.json`, then renders `report.png` from an HTML page with Playwright.
- `bench/schedule.mjs`: runs the pilot, then the 5 interleaved pairs, and respects the headroom rule.

## Budget

12 runs (2 pilot + 10 scored) at about 20-30 minutes each come to about 5 hours of wall time, all run one after another. The share of your Claude limits is unknown until the pilot measures it. If one pair uses more than about 25% of a 5-hour window, the schedule spreads the pairs over several windows.

## Known risks

- Claude Code may run more than 3 subagents at once. This is recorded and flagged, not prevented.
- `result.modelUsage` may or may not include subagent tokens. The pilot checks this against the transcripts.
- In arm F, Opus cannot fix code by hand. This is foreman's design, not a handicap to correct.
- The OpenCode Go and Claude subscriptions are different products, so the report compares cost in API-equivalent dollars and shows each limit on its own axis. It does not convert one into the other.
