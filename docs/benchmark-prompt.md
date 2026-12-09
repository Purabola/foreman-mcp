Build the benchmark harness that compares foreman against plain Claude Code. The design is in /Users/purabola/code/foreman-mcp/docs/benchmark.md (uncommitted in the main checkout; builders should read it by that absolute path). Treat it as the source of truth, and read it fully before you plan.

Scope: build and verify the harness only. Do not start real benchmark runs, and do not run the pilot; I will do that after reviewing your work.

Setup
- Work in /Users/purabola/code/foreman-mcp on a new branch, feat/benchmark (create it from main before you delegate). Merge every task into that branch. Do not touch main.
- Everything new goes under bench/. Do not change src/ or web/. If you need a helper from web/server/opus.ts (writeSpawnConfig, childEnv, the tool lists), import it; if something there is not exported, ask me first.

What to build (split it however you think best; these can mostly run in parallel)
1. bench/task/: the starting repo every run gets. Vite + TypeScript, dependencies installed, an empty src/main.ts, and GAME.md (the full game spec, see below). Plus one visible smoke test behind `npm test` that builds the game, loads it, and checks that window.__game exists and state().screen is "menu". Playwright must use the installed Chrome (channel "chrome"); do not download browsers. Also a stretch file (GAME-stretch.md) that the harness can add only when told to.
2. bench/hidden/: about 25 Playwright checks driven only through window.__game (list in the design doc), and an install script that copies the suite to ~/.foreman-bench/hidden/.
3. bench/reference/: a reference build of the game made from GAME.md alone. Its only job is to prove the hidden suite is right: the suite must pass at least 95% against it. If a check fails because GAME.md is ambiguous, fix GAME.md and the check, not just the reference.
4. bench/run.mjs <F|C> [--stretch] [--dry-run]: one run end to end, as the design says: fresh workspace in ~/foreman-bench/runs/<id>/ws, headroom check, limits before and after, headless `claude -p` with stream-json for the arm (F: the foreman slim spawn config with FOREMAN_MAX_PARALLEL=3; C: the same config minus the foreman MCP server, Agent tool allowed, Edit and Write allowed), the run id in --append-system-prompt, deny rules for the hidden paths, the 35-minute cap, the nudge rule, and raw logs in runs/<id>/raw/. Both arms get unattended permissions in the same way (the same allow list, apart from foreman's no-edit rule). Plus bench/collect.mjs (raw logs to metrics.json, every metric in the design's table) and bench/schedule.mjs (pilot, then interleaved pairs, with the headroom rule).
5. bench/grade.mjs (hidden suite, 4 screenshots and a 20-second scripted play video per build, the blind judge run, and a small server that serves a pair as /a and /b for my playtest with a score form) and bench/report.mjs (results.json, then report.png rendered from an HTML page with Playwright, laid out as in the design).

GAME.md requirements (write it carefully; the hidden checks depend on it)
- Side view of a singles court, in metres: net at x = 0, net height 1.524, player side x in [-6.7, 0), CPU side x in (0, 6.7], short service line at |x| = 1.98.
- Fixed timestep 1/120 s. Gravity 9.81. Quadratic drag a = -k|v|v with k = 0.21 per metre (terminal speed about 6.8 m/s).
- Shots (keys KeyZ clear, KeyX drop, KeyC smash; Space serves): give an exact speed and angle for each, the reach rule, and when a smash is allowed. Movement with ArrowLeft and ArrowRight at a fixed speed, limited to the player's own side.
- Rules: rally scoring, game to 11, win by 2, cap at 15. The winner of a rally serves next. The serve side is right when the server's score is even. Line calls for in, out, net and short serve, and which side wins the point for each.
- CPU opponent with 3 levels (easy, normal, hard): an exact move speed and reaction delay for each, and a rule for picking shots.
- The test hook window.__game with exact signatures and an exact state() shape: seed(n), manual(on) (stop the real-time loop so only step() moves time), step(ms), press(code), release(code), state(). state() includes screen, difficulty, score, server, serveSide, rally, shuttle {x, y, vx, vy, inPlay}, player and CPU positions, lastCall, winner, and audio {created, lastSound}.
- Art and sound made only in code: canvas#court at 960x540, court, net, players, a shuttle drawn along its velocity, a trail, a hit flash, a score board, a simple crowd. WebAudio sounds named hit, smash, thud, net and crowd, with state().audio.lastSound set even when the AudioContext is suspended. No image or audio files, no network requests, no web fonts.
- Screens: menu (ArrowUp and ArrowDown pick the difficulty, Enter starts), Escape pauses and resumes, and a game-over screen (Enter goes back to the menu).
- Size it so plain Claude Code with 3 Opus subagents would need about 15-25 minutes, with 3 parts of similar size (engine, art and render, play layer).

Verification before you report done
- The hidden suite passes at least 95% against bench/reference.
- `node bench/run.mjs F --dry-run` and `node bench/run.mjs C --dry-run` build the workspace and print the exact command, env, settings and prompts without calling any model.
- collect.mjs and report.mjs produce metrics.json and report.png from a recorded fixture, with no model calls. grade.mjs runs the judge against a stub.
- One tiny real smoke call per arm (a one-word prompt, not the game) to prove the launch works: the subscription is used (apiKeySource none), and the expected skills and MCP servers appear in init. No other paid model calls while building.
- Show me report.png from the fixture.

When you are done, end your turn with a short summary for me: what is on feat/benchmark, what was verified and how, what was not verified, and anything you want me to decide before the pilot. If you need a decision while working, ask in plain text and end your turn.
