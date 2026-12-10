# Foreman plugin for Claude Code: design decisions

Decided with the user on 2026-12-09. Opus stays in the Claude desktop app. The
plugin (`plugin/foreman`) shows the builders there and wakes Opus. The foreman web
dashboard becomes the detailed view of the builders.

## Behaviour

- **Owner.** The session that runs `/foreman` owns that project. Other sessions in
  the same project get a read-only status line, no wakes and no cards.
- **Wakes.** Every foreman event (DONE, question, STALLED, failure) wakes Opus at
  once. If a turn is running, the event enters it at its next step
  (`prompt.submit` with `wait: false`). The message tells Opus to handle the event,
  then go back to what the user asked. Events that arrive close together go in one
  message.
- **Waiting.** With the plugin loaded, Opus ends its turn after delegating and waits
  for a wake. Without it (bench, `claude -p`), Opus uses `wait_any` as before. The
  plugin tells the skill which mode applies.
- **Builder questions.** Opus answers technical questions. A question Opus marks as
  a product question goes to the user as an answer card in the chat (and in the
  pane). The user's answer goes straight to the builder, and Opus sees it.
- **Edit guard.** Warn only: when Opus edits a file in foreman mode, the chat shows a
  warning line. Nothing is blocked.
- **Notifications.** Only when the user is needed: a product question passed to the
  user, Opus stopped while builders wait on a user decision, and the plan finished.
- **Finish.** When the plan finishes, the chat card collapses to one summary line
  (tasks merged, builder cost, time) and the pane shows "done" until the next
  `/foreman`.

## What shows where

- **Chat card.** One live card per `delegate_batch`, a row per builder: state, time,
  cost, last step. It updates in place until all its tasks merge.
- **Pane.** Opens docked on `/foreman`. Top: the plan checklist with progress. Below:
  builders grouped by state (asking, building, to review, merged). Actions per
  builder: Stop, Open in foreman, Send a note. No merge or discard.
- **Widget** (minimized pane): a minimal plan progress bar with counts by state.
- **Status line:** counts and builder cost, for example
  `3 building · 1 asking · 2 to review · $0.14`.
- **Costs:** builder dollars only. Opus usage stays in the app's own usage view.
- **Phone** (Remote Control): compact cards with counts, and a working answer card.
  No pane.
- **Commands:** `/foreman-pane` reopens the pane. `/foreman-off` ends foreman mode
  in the session (no wakes, no warnings, the pane closes).
- **After `/foreman-off`**, a plan or delegate call asks the user with a popup
  ("Turn foreman back on for this session?": Turn on / Keep off). Keep off is
  remembered until the next `/foreman-off`. The tool call always goes ahead.

## Look

- Follow the app theme: the app's own text, border and surface colours, light and
  dark. Only states get their own hue, through theme keys (`warning` asking,
  `claude` building, `suggestion` to review, `success` merged, `error` failed), and
  every state also has its own mark, so colour is never the only signal.

## Install

- Loaded from `~/code/foreman-mcp/plugin/foreman` through `CLAUDE_CODE_PLUGIN_DIRS`.
- Replaces `plugin/foreman-dash`: reuse its data reads, then delete it.

## Web dashboard changes (same round)

- Hide the Opus chat pane; keep its code.
- One project picker at the top of the sidebar replaces the duplicate per-project
  buttons. The sidebar shows one set of pane buttons for the picked project.
- Several projects on screen split the whole window as a grid: two side by side,
  three or four in a 2 x 2 grid.

## Interfaces (the contract between the back end and the plugin)

### Event and board stream: `src/watch.js`

`node src/watch.js --project <dir> --session <sessionId> [--alias <oldId>]... [--consume]`

A long-running process. Every 1.5 s it runs `C.sweepExits()` (so exits, queued
starts and stall checks happen while Opus is idle) and prints NDJSON to stdout.
`--alias` names an id the session had before `/clear` or a resume: the MCP server
keeps the id it was started with and stamps it on new tasks, so the watcher counts
those tasks as its own too.

- `{"type":"board", ...}` at start, whenever the board changes, and when the
  owner's claim goes stale (so a peer learns that the owner is gone even on an
  idle board):
  ```
  { "type": "board", "project": "/abs/root", "projectName": "Ballast",
    "plan": { "goal": "...", "steps": [{ "id": "s1", "title": "...", "status": "todo|doing|done|blocked|dropped" }] } | null,
    "tasks": [{ "id", "title", "state", "kind", "mode", "plan_step", "depends_on": [],
                "startedAt", "endedAt", "minutes", "cost", "progress", "lastStep",
                "ui": "asking|building|review|merged|queued|failed",
                "openQuestion": { "qid", "question", "options": [], "my_default", "forUser": bool, "context" } | null,
                "stalled": bool, "mergeCommit": "abc1234" | null }],
    "totals": { "asking", "building", "review", "merged", "queued", "failed", "cost" },
    "owner": { "session": "...", "at": "...", "aliases": ["..."] } | null }
  ```
  Only build tasks of this project; scouts are left out. `ui` maps: an open
  question → asking; running/starting → building; done/reviewing → review;
  merged → merged; queued → queued; stopped/failed/stalled → failed. An open
  question counts only when it was asked in the task's current run.
- `{"type":"events","text":"<the same text wait_any returns>","events":[...]}`:
  only with `--consume`. Events go to the session that delegated the task
  (`meta.plannerSession`, under `--session` or an `--alias`), owner or not; tasks
  with no planner session go to the owner. A task a subagent delegated
  (`meta.plannerAgent`) is left to that subagent's own `wait_any`. Events of a
  planner session that has ended go to another planner of the project after a
  minute; a session is alive while its MCP server runs (heartbeat
  `~/.foreman/sessions/<session>.json`, see `src/sessions.js`) or its plugin owns
  the project, so a busy session never loses its events. The watcher moves each
  event it prints from the inbox to `~/.foreman/taken/` (adding `takenAt` and
  `takenBy`), so no event is delivered twice, and prunes taken files after 10
  minutes.
- `{"type":"replay","text":"...","events":[...]}`: printed first at startup with
  `--consume` when this session (or an `--alias`) took events in the last 10
  minutes. The plugin submits only ids it has not submitted yet, so a plugin
  reload or crash loses no wake.
- `{"type":"error","message":"..."}` for a failure it survives.

It exits when stdin closes (the plugin ends the loop).

### Actions: `src/snapshot.js`

- `snapshot.js own <dir> <sessionId> [oldId...]`: this session owns the project
  (`~/.foreman/owners/<projectKey>.json` = `{ session, at, aliases? }`). The newest
  claim wins. `aliases` are the ids the session had before `/clear`; the claim
  covers them (the server's "the plugin wakes you" check and `ask_user` too).
- `snapshot.js disown <dir> <sessionId>`: drop the claim if it is this session's.
- `snapshot.js subagent <agentId> <taskId...>`: tasks a subagent delegated. It shares
  the session's id, so the watcher leaves their events to the subagent's `wait_any`.
- `snapshot.js subagent-done <agentId>`: the subagent ended; its open tasks go back
  to the session's wakes.
- `snapshot.js answer <taskId> <qid> <text>`: answer as the user (`by: "USER"`).
- `snapshot.js note <taskId> <text>`: a note to a running builder.
- `snapshot.js stop <taskId>`: already exists.

All print JSON `{ ok: true, ... }` or `{ ok: false, error }`.

### Planner tool: `ask_user`

`ask_user(task_id, question_id, context, choices?)` marks an open builder question
as a product question for the user (`forUser: true`, with `context` and optional
`choices`) in the question file. It succeeds only while a session owns the project
(fresh owner file); otherwise it tells Opus to ask with its own question dialog and
answer with `answer`. The plugin shows the card, sends the user's answer with
`snapshot.js answer`, and tells Opus with a `[foreman]` message.

### Wait mode

With the plugin active, the plugin adds a system prompt section telling Opus: after
delegating, end the turn and do not call `wait_any`; `[foreman]` messages carry the
events, sometimes in the middle of a turn: handle them, then continue the user's
request; pass product questions on with `ask_user`. Subagents are never woken: the
server's delegate/reply/reopen text tells a subagent to call `wait_any` itself.

### Ownership changes

- `/clear` or a resume: the plugin claims the project under the new id, with the
  old ids as aliases, and restarts its watcher with `--alias`.
- Another session runs `/foreman`: the old owner becomes a displaced peer. Its
  watcher still takes the events of the tasks it delegated and wakes its Opus.
  When the other session leaves (its claim is gone or stale), the displaced
  session owns the project again and says so; if it cannot, it tells Opus that
  wake mode ended.
