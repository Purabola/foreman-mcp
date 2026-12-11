// Foreman in Claude Code: shows the builders (batch cards, answer cards, a pane,
// a status line) and wakes Opus when builders need it. See README.md and
// docs/plugin-design.md. Off until /foreman or a plan/delegate call: no timers
// and no processes then, only a few file reads at session start.
import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register, Timer } from 'claude-code'

import type { Batch, Board, EditWarning, Finish, Mode, OffPeriod, PendingWake, QuestionCard, Role, SentEvent, Task } from '../types'
import {
  batchCard, compactCard, editWarning, eventRows, notHereLine, pane, questionCard, summaryLine, widget,
  type Ui,
} from './draw'
import {
  AFTER_DELEGATE, ASK_MS, ASK_ON, FINISH_QUIET_MS, KEEP_OFF, MAX_SENT, NODE, ORPHAN_MS, PANE, SENT_MS, SNAP, TURN_ON,
  WAIT_MODE, WAKE_RETRY_MS, WATCH, WEB,
  answerText, batchDone, batchOrphan, eventIds, eventLines, eventsSubset, hasPlan, isFinished, ownerFresh, parseLine,
  relPath, rowId, runTasks, splitLines, statusText, summaryText, taskIdsFromResult, totalsOf, wakeText,
} from './model'

type $ = EngineInterface

// ── session state: $.state atoms, which outlive a reload (change a shape tag when fields change) ──
const OFF: Mode = { role: 'off', cwd: '', session: '', since: 0 }

const mode = atom({ plugin: 'foreman', key: 'mode' } as const, OFF, { shape: 'mode-1' })
const board = atom({ plugin: 'foreman', key: 'board' } as const, null as Board | null, { shape: 'board-1' })
const batches = atom({ plugin: 'foreman', key: 'batches' } as const, [] as Batch[], { shape: 'batches-1' })
const questions = atom({ plugin: 'foreman', key: 'questions' } as const, [] as QuestionCard[], { shape: 'questions-1' })
const edits = atom({ plugin: 'foreman', key: 'edits' } as const, [] as EditWarning[], { shape: 'edits-1' })
/** Events text the watcher printed that has not reached Opus yet, with its event ids. */
const pending = atom({ plugin: 'foreman', key: 'pending' } as const, [] as PendingWake[], { shape: 'pending-2' })
/** Ids of the events that reached Opus in the last SENT_MS: a replay line skips them. */
const sent = atom({ plugin: 'foreman', key: 'sent' } as const, [] as SentEvent[], { shape: 'sent-1' })
/** Set by /foreman-off: a plan or delegate call then asks before it turns foreman on again. */
const offPeriod = atom({ plugin: 'foreman', key: 'offPeriod' } as const, null as OffPeriod | null, { shape: 'off-period-1' })
const finish = atom({ plugin: 'foreman', key: 'finish' } as const, { seen: false, last: false, done: false } as Finish, { shape: 'finish-2' })
/** The task whose note field is open in the pane. */
const noteFor = atom({ plugin: 'foreman', key: 'noteFor' } as const, null as string | null)
/** The last pane action's result, one line. */
const flash = atom({ plugin: 'foreman', key: 'flash' } as const, null as string | null)
/** The watcher's last error, one line. */
const error = atom({ plugin: 'foreman', key: 'error' } as const, null as string | null)
/** Typed answers not sent yet, by card id: they outlive a reload. */
const drafts = atom({ plugin: 'foreman', key: 'drafts' } as const, {} as Record<string, string>, { shape: 'drafts-1' })
/**
 * The session ids this process had before /clear or a resume. The MCP server keeps the id it
 * was started with and stamps it on new tasks, so every claim and watcher covers these too.
 */
const pastIds = atom({ plugin: 'foreman', key: 'pastIds' } as const, [] as string[], { shape: 'past-ids-1' })
/** The repo-setup text Opus must follow until a claim succeeds (core.js repoSetupHint, via snapshot.js own). */
const repoSetup = atom({ plugin: 'foreman', key: 'repoSetup' } as const, null as { cwd: string; text: string } | null, { shape: 'repo-setup-1' })
const MAX_PAST_IDS = 10

const START_TOOLS = new Set(['mcp__foreman__plan', 'mcp__foreman__delegate', 'mcp__foreman__delegate_batch'])
const CARD_TOOLS = new Set(['mcp__foreman__delegate', 'mcp__foreman__delegate_batch'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const MAX_RETRIES = 3
/** A watcher that ran this long and sent a board counts as healthy: its retries start over. */
const HEALTHY_MS = 30_000
/** At most one new claim of the project in this time. */
const CLAIM_GAP_MS = 30_000
/** A failed claim is not tried again (and not toasted again) in this time. */
const CLAIM_FAIL_MS = 10_000
/** No 'Opus stopped' notice while the card's own notice is younger than this. */
const NOTIFY_GAP_MS = 60_000
const WAKE_ERROR = 'Could not wake Opus'
/** Waits between looks for the new session id after /clear. */
const REBIND_MS = 500
const REBIND_TRIES = 20

/** key: what the watcher was started for (role, ids, consume); consume: it takes events and wakes Opus. */
type Watcher = { token: Child; role: Role; key: string; consume: boolean; startedAt: number }

// ── module state (a reload starts it over; session.start re-attaches) ──
let watcher: Watcher | null = null
let activating: Promise<boolean> | null = null
let lastBoardJson = ''
let wakeTimer: Timer | null = null
let wakeRetryTimer: Timer | null = null
let wakeTries = 0
let retryTimer: Timer | null = null
let retries = 0
let finishTimer: Timer | null = null
let rebindTimer: Timer | null = null
let lastClaim = 0
let failedClaim: { cwd: string; at: number } | null = null
/** The repo-setup failure already toasted: one toast per folder and text per failure period. */
let repoSetupToasted = ''
/** The 'turn foreman back on' question while a call waits for it: later calls share the answer. */
let asking: Promise<boolean> | null = null
/** The dialog is still up (its call stopped waiting): no second dialog meanwhile. */
let dialogOpen = false
/** Event ids of the wake that prompt.submit is sending now: a replay meanwhile skips them. */
let sending: string[] = []
/**
 * Full text hidden behind each short wake line, by the token at its end (`#w12`):
 * the user sees the one short line, the model reads the full text as context.
 */
const hidden = new Map<string, string>()
let wakeSeq = 0
/** Events arriving within this time go to Opus in one wake. */
const WAKE_BATCH_MS = 3000
const MAX_HIDDEN = 50
const HIDDEN_HEAD = 'Details of the [foreman] message above:'

type SnapResult = { ok: boolean; error?: string; [k: string]: unknown }

/** The repo-setup texts from core.js repoSetupHint: Opus follows them itself, so they must reach it whole. */
const REPO_SETUP_MARKERS = ['not a git repository', 'has no commits yet', 'is not a project folder', 'does not exist']
const isRepoSetupError = (s?: string) => !!s && REPO_SETUP_MARKERS.some(m => s.includes(m))
/** Snapshot errors are cut to 300 chars, except a repo-setup text, which Opus needs in full. */
const snapError = (s: string) => s.slice(0, isRepoSetupError(s) ? 2000 : 300)

async function snap($: $, args: string[]): Promise<SnapResult> {
  try {
    const r = await $.process.run([NODE, SNAP, ...args], { timeoutMs: 30000 })
    const out = JSON.parse(r.stdout || '{}') as SnapResult
    return typeof out.ok === 'boolean' ? out : { ok: false, error: snapError(r.stderr || r.stdout || 'no answer') }
  } catch (err) {
    return { ok: false, error: snapError(String((err as Error)?.message ?? err)) }
  }
}

const openWeb = ($: $, task?: string) =>
  $.process.run(['open', task ? `${WEB}#/task/${task}` : WEB]).catch(() => undefined)

const showPane = ($: $) => $.ui.open({ id: PANE, title: 'Foreman' }).catch(() => undefined)

// ── the watcher: src/watch.js, held open (it exits when its stdin closes) ──

function stopWatcher($: $) {
  const w = watcher
  watcher = null
  retryTimer?.cancel()
  retryTimer = null
  if (!w) return
  void $.process.end({ token: w.token }).catch(() => undefined)
    .then(() => $.process.close({ token: w.token }).catch(() => undefined))
}

/** One watcher at a time: calls made while one starts wait for it. */
let starting: Promise<void> = Promise.resolve()
function ensureWatcher($: $, m: Mode): Promise<void> {
  starting = starting.then(() => startWatcher($, m), () => startWatcher($, m))
  return starting
}

/** True when this mode gets wakes: the owner, or a displaced owner for the tasks it delegated. */
const wakesHere = (m: Mode) => m.role === 'owner' || (m.role === 'peer' && m.displaced === true)

async function startWatcher($: $, m: Mode) {
  if (m.role === 'off') return
  const consume = wakesHere(m)
  const aliases = (m.aliases ?? []).filter(a => a && a !== m.session)
  const key = [m.role, m.session, ...aliases, consume ? 'consume' : 'read'].join('|')
  if (watcher && watcher.key === key) return
  stopWatcher($)
  // A displaced owner's watcher takes only events of its own session's tasks (src/watch.js).
  const argv = [NODE, WATCH, '--project', m.cwd, '--session', m.session, ...aliases.flatMap(a => ['--alias', a]), ...(consume ? ['--consume'] : [])]
  try {
    const { token } = await $.process.open({ argv, cwd: m.cwd })
    const w: Watcher = { token, role: m.role, key, consume, startedAt: await $.clock.now() }
    watcher = w
    void pump($, w)
  } catch (err) {
    await update($, error, () => `Could not start the foreman watcher: ${String((err as Error)?.message ?? err).slice(0, 200)}`)
  }
}

async function pump($: $, w: Watcher) {
  let rest = ''
  for (;;) {
    let piece
    try { piece = await $.process.read({ token: w.token }) } catch { break }
    if ('exit' in piece) break
    if (!('text' in piece) || piece.stream !== 'stdout') continue
    const split = splitLines(rest, piece.text)
    rest = split.rest
    for (const line of split.lines) {
      if (watcher !== w) return
      try { await onLine($, w, line) } catch (err) { $.ui.log(`foreman: ${String(err)}`, { to: 'debug' }) }
    }
  }
  if (watcher !== w) return
  // It stopped by itself: try again a few times while foreman mode is on.
  watcher = null
  const m = await read($, mode)
  if (m.role === 'off') return
  if (retries >= MAX_RETRIES) {
    await update($, error, () => 'The foreman watcher stopped. Run /foreman-pane to start it again.')
    return
  }
  retries += 1
  retryTimer = $.clock.after(5000, () => { retryTimer = null; void read($, mode).then(cur => ensureWatcher($, cur)) })
}

/** One NDJSON line of the watcher. */
async function onLine($: $, w: Watcher, line: string) {
  const msg = parseLine(line)
  if (!msg) return
  if (msg.type === 'board') {
    // Only a board from a watcher that has run a while shows it is healthy; error lines never do.
    if ((await $.clock.now()) - w.startedAt > HEALTHY_MS) retries = 0
    await onBoard($, msg)
  } else if (msg.type === 'error') {
    await update($, error, () => msg.message)
  } else if (!w.consume) {
    // A read-only watcher takes no events.
  } else if (msg.type === 'events') {
    await queueWake($, { text: msg.text, ids: eventIds(msg.events).filter(x => x !== null) })
  } else {
    await queueReplay($, msg.text, msg.events)
  }
}

/** Sets the status line unless foreman mode went off meanwhile. False when it is off. */
async function setStatus($: $, text: string | undefined) {
  if ((await read($, mode)).role === 'off') return false
  $.ui.status(text)
  return true
}

async function onBoard($: $, b: Board) {
  const json = JSON.stringify(b)
  if (json !== lastBoardJson) {
    lastBoardJson = json
    await update($, board, () => b)
  }
  const m = await read($, mode)
  if (m.role === 'off') return
  const err = await read($, error)
  // A failed wake stays on show while its events still wait.
  if (err !== null && !(err.startsWith(WAKE_ERROR) && (await read($, pending)).length)) await update($, error, () => null)
  const now = await $.clock.now()
  const fresh = ownerFresh(b.owner, now)

  if (m.role === 'peer') {
    // The owner is gone. A displaced owner takes the project back (its Opus still
    // waits for wakes); a plain peer has nothing to watch any more.
    if (!fresh) {
      if (m.displaced) await reclaim($, m)
      else await leavePeer($)
      return
    }
    const line = statusText(totalsOf(runOf(b, [])), 'peer')
    await setStatus($, m.displaced ? `another session took foreman · ${line}` : line)
    return
  }

  // The owner file names someone else, or nobody watches it: take it back, or step aside.
  if (!b.owner || b.owner.session !== m.session || !fresh) {
    if (b.owner && b.owner.session !== m.session && fresh) { await yieldProject($, m); return }
    await claimAgain($, m, now)
  }

  // A card whose ids the result did not name takes the tasks that appeared since the call.
  const list = await read($, batches)
  if (list.some(x => x.known)) {
    await update($, batches, cur => cur.map(x => {
      if (!x.known) return x
      const known = x.known
      const fresh = b.tasks.filter(t => !known.includes(t.id) && (known.length > 0 || t.ui !== 'merged')).map(t => t.id)
      return fresh.length ? { ...x, taskIds: fresh, known: null } : x
    }))
  }

  const run = runOf(b, await read($, batches))
  if (!(await setStatus($, statusText(totalsOf(run), m.role)))) return

  await syncQuestions($, b)

  // A plan already finished at activation is no news: only a change counts.
  const last = isFinished(b, run)
  const f = await read($, finish)
  if (!f.seen) await update($, finish, () => ({ seen: true, last, done: false }))
  else if (f.last !== last) {
    if (!last) {
      finishTimer?.cancel()
      finishTimer = null
      await update($, finish, () => ({ seen: true, last: false, done: false }))
    } else if (hasPlan(b)) {
      await update($, finish, () => ({ seen: true, last: true, done: true }))
      notifyFinished($, b, run)
    } else {
      // No plan: more delegates may follow, so wait for a quiet time first.
      await update($, finish, () => ({ seen: true, last: true, done: false }))
      await armFinish($)
    }
  }
}

function notifyFinished($: $, b: Board, run: Task[]) {
  const head = hasPlan(b) ? 'Plan finished.' : 'Builders finished.'
  void $.ui.notify(`${head} ${summaryText(b.projectName, run)}`, { title: 'Foreman', key: 'finished' }).catch(() => undefined)
}

const lastDelegateAt = async ($: $) => Math.max(0, ...(await read($, batches)).map(x => x.at))

/** Confirms a finish without a plan FINISH_QUIET_MS after the last delegate. */
async function armFinish($: $) {
  finishTimer?.cancel()
  finishTimer = null
  const wait = (await lastDelegateAt($)) + FINISH_QUIET_MS - (await $.clock.now())
  if (wait > 0) finishTimer = $.clock.after(wait, () => { finishTimer = null; void confirmFinish($) })
  else await confirmFinish($)
}

async function confirmFinish($: $) {
  if ((await read($, mode)).role !== 'owner') return
  const b = await read($, board)
  const f = await read($, finish)
  if (!b || !f.last || f.done) return
  const run = runOf(b, await read($, batches))
  if (!isFinished(b, run)) return
  if ((await $.clock.now()) - (await lastDelegateAt($)) < FINISH_QUIET_MS) { await armFinish($); return }
  await update($, finish, () => ({ seen: true, last: true, done: true }))
  notifyFinished($, b, run)
}

/** Claims the project again (owner file gone, stale, or another's that is stale); once per CLAIM_GAP_MS. */
async function claimAgain($: $, m: Mode, now: number) {
  if (now - lastClaim < CLAIM_GAP_MS) return
  lastClaim = now
  const r = await snap($, ['own', m.cwd, m.session, ...(m.aliases ?? [])])
  if (!r.ok) await update($, error, () => `Could not claim this project again: ${r.error ?? 'unknown error'}`)
  else { repoSetupToasted = ''; await update($, repoSetup, () => null) }
}

/**
 * A fresh claim of another session took the project: send what waits, then watch the board
 * read-only. The tasks this session delegated still belong to it (their events go to their own
 * planner session only), so its watcher keeps taking those and waking Opus, which was told to
 * end its turn and wait for wakes.
 */
async function yieldProject($: $, m: Mode) {
  await flushWakes($)
  stopWatcher($)
  stopTimers()
  const peer: Mode = { ...m, role: 'peer', displaced: true, since: Date.now() }
  await update($, mode, () => peer)
  await update($, flash, () => 'Another session took foreman in this project. This view is read-only; the builders you started still wake you. Run /foreman to take it back.')
  $.ui.status('foreman · another session took foreman · read-only')
  $.ui.toast('foreman: another session took foreman in this project. This session is read-only now; its own builders still wake it.')
  retries = 0
  await ensureWatcher($, peer)
}

/** A displaced owner whose usurper left: own the project again and say so. */
async function reclaim($: $, m: Mode) {
  const r = await snap($, ['own', m.cwd, m.session, ...(m.aliases ?? [])])
  if (!r.ok) {
    // Wakes end here: tell Opus, which still waits for them, and hand it what waited.
    let left: PendingWake[] = []
    await update($, pending, cur => { left = cur; return [] })
    await leavePeer($)
    $.ui.toast(`foreman: could not take this project back: ${r.error ?? 'unknown error'}`)
    const text = [WAKE_MODE_ENDED, ...(left.length ? [wakeText(left.map(c => c.text))] : [])].join('\n\n')
    void wake($, '[foreman] wake mode ended (details attached)', text)
      .then(async r => { if (r.drop === undefined) await markSent($, left) }).catch(() => undefined)
    return
  }
  lastClaim = await $.clock.now()
  repoSetupToasted = ''
  await update($, repoSetup, () => null)
  stopWatcher($)
  const owner: Mode = { ...m, role: 'owner', displaced: false, since: Date.now() }
  await update($, mode, () => owner)
  await update($, flash, () => null)
  retries = 0
  $.ui.status(statusText(undefined))
  $.ui.toast('foreman: the other session left. This session runs foreman in this project again.')
  await ensureWatcher($, owner)
}

/** Peer mode without a live owner: stop watching and go off. */
async function leavePeer($: $) {
  stopWatcher($)
  await update($, mode, () => OFF)
  $.ui.status(undefined)
}

function stopTimers() {
  wakeTimer?.cancel()
  wakeTimer = null
  wakeRetryTimer?.cancel()
  wakeRetryTimer = null
  finishTimer?.cancel()
  finishTimer = null
  rebindTimer?.cancel()
  rebindTimer = null
}

/** Both notices of a question card: its own, and the 'Opus stopped' one. */
function cancelNotices($: $, id: string) {
  void $.ui.cancelNotify(id).catch(() => undefined)
  void $.ui.cancelNotify(`stopped-${id}`).catch(() => undefined)
}

/**
 * A card per product question (forUser), once per qid; a card whose question closed says so,
 * and a closed card whose question is open again opens again.
 */
async function syncQuestions($: $, b: Board) {
  const cards = await read($, questions)
  const now = await $.clock.now()
  const open = b.tasks.filter(t => t.openQuestion?.forUser)
  const fresh: QuestionCard[] = []
  const reopened: QuestionCard[] = []
  for (const t of open) {
    const q = t.openQuestion
    if (!q) continue
    const id = rowId('q', t.id, q.qid)
    const text = { title: t.title, question: q.question, context: q.context ?? '', choices: q.choices?.length ? q.choices : q.options, myDefault: q.my_default ?? '' }
    const card = cards.find(c => c.id === id)
    if (!card) {
      fresh.push({ id, task: t.id, qid: q.qid, ...text, answer: null, isClosed: false, error: null, notifiedAt: now, stoppedAt: null })
    } else if (card.isClosed && card.answer === null) {
      reopened.push({ ...card, ...text, isClosed: false, error: null, sending: false, notifiedAt: now, stoppedAt: null })
    }
  }
  const stillOpen = new Set(open.map(t => rowId('q', t.id, t.openQuestion?.qid ?? '')))
  const closing = cards.filter(c => c.answer === null && !c.isClosed && !stillOpen.has(c.id)).map(c => c.id)
  if (!fresh.length && !closing.length && !reopened.length) return
  await update($, questions, cur => [
    ...cur.map(c => (closing.includes(c.id) ? { ...c, isClosed: true } : reopened.find(r => r.id === c.id) ?? c)),
    ...fresh.filter(q => !cur.some(c => c.id === q.id)),
  ].slice(-50))
  for (const id of closing) cancelNotices($, id)
  for (const q of fresh) await $.ui.place({ id: q.id })
  for (const q of [...fresh, ...reopened]) {
    void $.ui.notify(`${q.title} asks: ${q.question}`, { title: 'Foreman: a product question for you', key: q.id }).catch(() => undefined)
  }
}

// ── wakes ──

const clipTitle = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

/** One short item per event in the full text: kind, task id, title (questions: the question id). */
function shortItems(fullTexts: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const text of fullTexts) {
    for (const m of text.matchAll(/^(DONE|QUESTION from|USER ACTION on|[A-Z_]+) (t[a-z0-9]+)(?: \((.*?)\))?(?: — question_id (\S+))?(?::|$| —)/gm)) {
      const kind = (m[1] ?? '').split(' ')[0] ?? ''
      const task = m[2] ?? ''
      const title = m[3] ?? ''
      const qid = m[4] ?? ''
      const item = kind === 'QUESTION'
        ? `QUESTION ${task}${qid ? ` ${qid}` : ''}`
        : `${kind} ${task}${title ? ` (${clipTitle(title, 50)})` : ''}`
      if (!item.trim() || seen.has(item)) continue
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

/** The one short line the user sees for these events: at most 6 items, then `+N more`. */
function shortForEvents(fullTexts: string[]): string {
  const items = shortItems(fullTexts)
  if (!items.length) return '[foreman] builder events arrived (details attached)'
  const shown = items.slice(0, 6)
  if (items.length > 6) shown.push(`+${items.length - 6} more`)
  return `[foreman] ${shown.join(' · ')}`
}

/**
 * Submits one short line; the full text rides as hidden context, attached by the
 * prompt.submit hook below. A retry calls wake() again, storing the text afresh.
 */
function wake($: $, short: string, full: string) {
  wakeSeq += 1
  const key = `#w${wakeSeq}`
  hidden.set(key, `${HIDDEN_HEAD}\n\n${full}`)
  while (hidden.size > MAX_HIDDEN) {
    const first = hidden.keys().next().value
    if (first === undefined) break
    hidden.delete(first)
  }
  return $.prompt.submit({ text: `${short} ${key}`, wait: false })
}

/** The hidden-context key a submitted text carries, if any (the last `#wN` in it). */
function hiddenKey(text: string): string | null {
  const hits = [...text.matchAll(/#w\d+/g)]
  return hits.length ? (hits.at(-1)?.[0] ?? null) : null
}

async function queueWake($: $, chunk: PendingWake) {
  await update($, pending, list => [...list, chunk])
  if (!wakeTimer) wakeTimer = $.clock.after(WAKE_BATCH_MS, () => { wakeTimer = null; void flushWakes($) })
}

/**
 * A replay line: events this session's watcher took in the last minutes, printed again at its
 * start (a reload or a crash may have lost them before they reached Opus). Only the events that
 * neither reached Opus nor wait to go are queued, with the text of just those events.
 */
async function queueReplay($: $, text: string, events: unknown[]) {
  const ids = eventIds(events)
  const now = await $.clock.now()
  const known = new Set([
    ...(await read($, sent)).filter(x => now - x.at < SENT_MS).map(x => x.id),
    ...(await read($, pending)).flatMap(c => c.ids),
    ...sending,
  ])
  // An event without an id cannot be matched: it counts as new.
  const keep = new Set(ids.flatMap((id, i) => (id === null || !known.has(id) ? [i] : [])))
  if (!keep.size) return
  await queueWake($, { text: eventsSubset(text, events, keep), ids: [...keep].flatMap(i => ids[i] ?? []) })
}

/** Remembers the events of these wakes as sent to Opus: the newest MAX_SENT of the last SENT_MS. */
async function markSent($: $, chunks: PendingWake[]) {
  const ids = chunks.flatMap(c => c.ids)
  if (!ids.length) return
  const now = await $.clock.now()
  await update($, sent, cur => [
    ...cur.filter(x => now - x.at < SENT_MS && !ids.includes(x.id)),
    ...ids.map(id => ({ id, at: now })),
  ].slice(-MAX_SENT))
}

/**
 * Sends every waiting events text to Opus in one prompt. The list is taken in one
 * step, so text that arrives meanwhile is never lost. A refused (drop) or failed
 * submit puts the text back in front and tries again after 5 s, 15 s, then 60 s.
 * True when nothing is left waiting.
 */
async function flushWakes($: $): Promise<boolean> {
  if (!wakesHere(await read($, mode))) return false
  let taken: PendingWake[] = []
  await update($, pending, cur => { taken = cur; return [] })
  if (!taken.length) return true
  let failure: string | null = null
  const ids = taken.flatMap(c => c.ids)
  sending = [...sending, ...ids]
  try {
    const r = await wake($, shortForEvents(taken.map(c => c.text)), wakeText(taken.map(c => c.text)))
    if (r.drop !== undefined) failure = r.drop || 'the prompt was dropped'
  } catch (err) {
    failure = String((err as Error)?.message ?? err) || 'unknown error'
  }
  // Ids count as sent only once the prompt went in: a reload before that replays them.
  try {
    if (failure === null) await markSent($, taken)
  } finally {
    sending = sending.filter(id => !ids.includes(id))
  }
  if (failure === null) {
    wakeTries = 0
    wakeRetryTimer?.cancel()
    wakeRetryTimer = null
    if ((await read($, error))?.startsWith(WAKE_ERROR)) await update($, error, () => null)
    return true
  }
  const back = taken
  const why = failure
  await update($, pending, cur => [...back, ...cur])
  await update($, error, () => `${WAKE_ERROR}: ${why.slice(0, 200)}. Trying again soon.`)
  if (!wakeRetryTimer) {
    const wait = WAKE_RETRY_MS[Math.min(wakeTries, WAKE_RETRY_MS.length - 1)] ?? 60_000
    wakeTries += 1
    wakeRetryTimer = $.clock.after(wait, () => { wakeRetryTimer = null; void flushWakes($) })
  }
  return false
}

// ── turning foreman mode on and off ──

/** Owner mode for this session: claim the project, open the pane, start the watcher.
 * `project` is the absolute project path a plan/delegate call names; without one the
 * session's folder is claimed. A session in a folder that is no repo (~/Downloads)
 * that delegates to another repo then still gets the plugin. */
function activate($: $, project?: string): Promise<boolean> {
  if (activating) return activating
  activating = (async () => {
    const cur = await read($, mode)
    if (cur.role === 'owner') { await ensureWatcher($, cur); return true }
    const cwd = project || (await $.session.cwd())
    const session = await $.session.id()
    const now = await $.clock.now()
    // A claim here just failed (not a repo, say): no second try and no second toast yet.
    if (failedClaim && failedClaim.cwd === cwd && now - failedClaim.at < CLAIM_FAIL_MS) return false
    // Ids from before a /clear: the MCP server may still stamp new tasks with one of them.
    const aliases = (await read($, pastIds)).filter(x => x && x !== session)
    const r = await snap($, ['own', cwd, session, ...aliases])
    if (!r.ok) {
      const errText = r.error ?? 'unknown error'
      if (isRepoSetupError(errText)) {
        // No repo (or no commits yet): tell Opus to set one up (the foreman:repo-setup
        // section), and do not throttle the retry: once Claude has run git init and a
        // first commit, the next plan/delegate must claim at once. One toast per folder
        // and text until a claim succeeds.
        const key = `${cwd}\n${errText}`
        if (repoSetupToasted !== key) {
          repoSetupToasted = key
          $.ui.toast(`foreman: could not claim this project: ${errText}`)
        }
        await update($, repoSetup, () => ({ cwd, text: errText }))
        return false
      }
      failedClaim = { cwd, at: now }
      $.ui.toast(`foreman: could not claim this project: ${errText}`)
      return false
    }
    failedClaim = null
    repoSetupToasted = ''
    await update($, repoSetup, () => null)
    lastClaim = now
    stopWatcher($)
    const m: Mode = { role: 'owner', cwd, session, since: Date.now(), ...(aliases.length ? { aliases } : {}) }
    await update($, mode, () => m)
    // Foreman is on again: a later /foreman-off starts a new off period.
    await update($, offPeriod, () => null)
    await update($, finish, () => ({ seen: false, last: false, done: false }))
    await update($, error, () => null)
    await update($, flash, () => null)
    retries = 0
    $.ui.status(statusText(undefined))
    void showPane($)
    await ensureWatcher($, m)
    return true
  })().finally(() => { activating = null })
  return activating
}

/**
 * Ends foreman mode here. Returns the mode it had and the events text that never
 * reached Opus: the caller hands that to Opus (a command may not submit a prompt).
 */
async function turnOff($: $): Promise<{ m: Mode; left: string[] }> {
  const m = await read($, mode)
  stopWatcher($)
  stopTimers()
  wakeTries = 0
  await update($, mode, () => OFF)
  // A new off period: the next plan or delegate call asks before turning foreman on again
  // (a /foreman-off while off renews it only if foreman was turned off before).
  if (m.role !== 'off' || (await read($, offPeriod))) {
    await update($, offPeriod, cur => ({ n: (cur?.n ?? 0) + 1, declined: false }))
  }
  let left: PendingWake[] = []
  await update($, pending, cur => { left = cur; return [] })
  await update($, noteFor, () => null)
  await update($, error, () => null)
  await update($, flash, () => null)
  $.ui.status(undefined)
  await $.ui.close({ id: PANE }).catch(() => undefined)
  if (m.role === 'owner') await snap($, ['disown', m.cwd, m.session])
  if (!wakesHere(m)) return { m, left: [] }
  // They go to Opus with the command's answer.
  await markSent($, left)
  return { m, left: left.map(c => c.text) }
}

/**
 * True when a plan or delegate call may turn foreman mode on. Silent unless the user ran
 * /foreman-off in this session: then it asks once per off period (a Keep off holds until
 * the next /foreman-off). The call itself goes on either way.
 */
async function mayTurnOn($: $): Promise<boolean> {
  if ((await read($, mode)).role === 'owner') return true
  const off = await read($, offPeriod)
  if (!off) return true
  if (off.declined) return false
  return askTurnOn($, off.n)
}

/**
 * Asks 'Turn foreman back on for this session?' in the engine's own question dialog.
 * Calls made while it is up wait for the same answer. With no answer in ASK_MS the call
 * goes on with foreman off; the dialog stays up, and its later answer still counts.
 */
function askTurnOn($: $, n: number): Promise<boolean> {
  if (asking) return asking
  if (dialogOpen) return Promise.resolve(false)
  dialogOpen = true
  // A dismissed dialog, or a run with nobody to ask (-p), rejects: off for now, not remembered.
  const reply: Promise<'on' | 'off' | 'none'> = $.ui.ask(ASK_ON, { options: [TURN_ON, KEEP_OFF], header: 'Foreman' })
    .then(a => (a.trim().toLowerCase() === TURN_ON.toLowerCase() ? 'on' as const : 'off' as const), () => 'none' as const)
    .finally(() => { dialogOpen = false })
  let timer: Timer | null = null
  const timeout = new Promise<'timeout'>(res => { timer = $.clock.after(ASK_MS, () => res('timeout')) })
  asking = Promise.race([reply, timeout]).then(async r => {
    timer?.cancel()
    asking = null
    if (r === 'timeout') {
      $.ui.toast('foreman: no answer, so foreman stays off for now. Answer the question to turn it back on.')
      void reply.then(late => lateAnswer($, n, late)).catch(() => undefined)
      return false
    }
    if (r === 'off') await decline($, n)
    return r === 'on'
  })
  return asking
}

/** Keep off: no more questions until the next /foreman-off. */
async function decline($: $, n: number) {
  await update($, offPeriod, cur => (cur && cur.n === n ? { ...cur, declined: true } : cur))
}

/** An answer that came after its call stopped waiting, in the same off period: act on it now. */
async function lateAnswer($: $, n: number, r: 'on' | 'off' | 'none') {
  const off = await read($, offPeriod)
  if (!off || off.n !== n || (await read($, mode)).role === 'owner') return
  if (r === 'off') await decline($, n)
  else if (r === 'on') await activate($)
}

/** Another session owns this project: read the owner file, no process needed. */
async function ownerElsewhere($: $, cwd: string): Promise<boolean> {
  try {
    const copy = await $.vcs.detect({ path: cwd })
    if (!copy) return false
    let root = copy.root
    const at = root.indexOf('/.foreman/wt/')
    if (at > 0) root = root.slice(0, at)
    const real = (await $.fs.stat(root, { resolve: true })).realPath ?? root
    const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(real))
    const key = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 12)
    const home = (await $.env.get('FOREMAN_HOME')) ?? `${(await $.env.get('HOME')) ?? ''}/.foreman`
    const o = JSON.parse(await $.fs.read(`${home}/owners/${key}.json`)) as { session?: string; at?: string; aliases?: unknown }
    const age = (await $.clock.now()) - Date.parse(String(o.at))
    const me = await $.session.id()
    const mine = o.session === me || (Array.isArray(o.aliases) && o.aliases.includes(me))
    return typeof o.session === 'string' && !mine && age < 2 * 60_000
  } catch {
    return false
  }
}

/**
 * After /clear: once the session id changed, claim (owner) and watch under the new id, with the
 * old ids as aliases. The MCP server keeps the id it was started with (its environment is fixed
 * at spawn) and stamps it on every task it creates, before and after /clear; if Claude Code
 * restarts it instead, the new id is the one. The claim and the watcher cover both, so wakes
 * stay immediate and the server's "plugin wakes you" check agrees with the plugin.
 */
async function rebind($: $, oldId: string, tries: number) {
  const m = await read($, mode)
  if (m.role === 'off') return
  const session = await $.session.id()
  if (session === oldId) {
    if (tries < REBIND_TRIES) rebindTimer = $.clock.after(REBIND_MS, () => { rebindTimer = null; void rebind($, oldId, tries + 1) })
    return
  }
  stopWatcher($)
  const aliases = mergeIds(m.aliases ?? [], [m.session, oldId, ...(await read($, pastIds))]).filter(x => x !== session)
  if (m.role === 'owner') {
    const r = await snap($, ['own', m.cwd, session, ...aliases])
    lastClaim = await $.clock.now()
    if (!r.ok) await update($, error, () => `Could not claim this project for the new session: ${r.error ?? 'unknown error'}`)
  }
  const cur: Mode = { ...m, session, aliases }
  await update($, mode, () => cur)
  retries = 0
  await ensureWatcher($, cur)
}

/** `a` then the ids of `b` it lacks, no blanks, the newest MAX_PAST_IDS. */
const mergeIds = (a: string[], b: string[]) => [...new Set([...a, ...b].filter(x => typeof x === 'string' && x.length > 0))].slice(-MAX_PAST_IDS)

// ── hooks ──

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'foreman-pane', description: 'Show the foreman pane: the plan and the builders' })
    await $.command.register({ name: 'foreman-off', description: 'End foreman mode in this session: no wakes, no warnings, the pane closes' })
    const m = await read($, mode)
    if (m.role === 'owner') {
      // A reload ended the watcher: claim again and re-attach; send what waited.
      await snap($, ['own', m.cwd, m.session, ...(m.aliases ?? [])])
      await ensureWatcher($, m)
      if ((await read($, pending)).length) void flushWakes($)
    } else if (m.role === 'peer' && m.displaced) {
      // A displaced owner keeps watching its own tasks (and takes the project back when free).
      await ensureWatcher($, m)
      if ((await read($, pending)).length) void flushWakes($)
    } else {
      // Off here: is another session running foreman in this project? File reads only; the start does not wait.
      void (async () => {
        if (await ownerElsewhere($, e.cwd)) {
          if ((await read($, mode)).role === 'owner') return
          const peer: Mode = { role: 'peer', cwd: e.cwd, session: await $.session.id(), since: Date.now() }
          await update($, mode, () => peer)
          $.ui.status(statusText(undefined, 'peer'))
          await ensureWatcher($, peer)
        } else if (m.role === 'peer') {
          await update($, mode, () => OFF)
          $.ui.status(undefined)
        }
      })().catch(() => undefined)
    }
    return started
  })

  // /clear or a resume: the process goes on under a new session id, and no session.start
  // fires. Claim the project for the new id and restart the watcher. Any other end:
  // drop the claim and stop the watcher (a restart claims again in session.start).
  on('session.end', async ($, e, next) => {
    const m = await read($, mode)
    // Remember the id this process had, foreman on or off: a later /foreman claims it too.
    if ((e.reason === 'clear' || e.reason === 'resume') && e.sessionId) {
      await update($, pastIds, ids => mergeIds(ids, [e.sessionId]))
    }
    if (m.role !== 'off') {
      if (e.reason === 'clear' || e.reason === 'resume') {
        rebindTimer?.cancel()
        rebindTimer = $.clock.after(REBIND_MS, () => { rebindTimer = null; void rebind($, e.sessionId, 0) })
      } else {
        stopWatcher($)
        stopTimers()
        if (m.role === 'owner') await snap($, ['disown', m.cwd, m.session])
      }
    }
    return next(e)
  })

  // /foreman, typed or called by the model, turns foreman mode on.
  on('skill.prompt', { skill: 'foreman' }, async ($, e, next) => {
    const isOn = await activate($)
    const r = await next(e)
    return isOn ? { text: `${r.text}\n\n${WAIT_MODE}` } : r
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'foreman') void activate($)
    // This plugin's own wake: attach its full text as hidden context. Anything
    // else (the user's prompts, other plugins) passes through untouched, and a
    // wake whose key is gone still shows its short line naming the events.
    const origin = (e as unknown as { origin?: { kind?: string; name?: string } }).origin
    if (origin?.kind === 'plugin' && origin.name === 'foreman') {
      const ev = e as unknown as { text?: string; context?: string[] }
      const key = typeof ev.text === 'string' ? hiddenKey(ev.text) : null
      const full = key ? hidden.get(key) : undefined
      if (key && full !== undefined) {
        hidden.delete(key)
        return next({ ...e, context: [...(ev.context ?? []), full] } as typeof e)
      }
    }
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    const owner = (await read($, mode)).role === 'owner'
    const setup = await read($, repoSetup)
    if (!owner && !setup) return r
    const sections = [...r.sections.filter(s => s.id !== 'foreman:wait-mode' && s.id !== 'foreman:repo-setup')]
    if (owner) sections.push({ id: 'foreman:wait-mode', text: WAIT_MODE, scope: 'session' as const })
    if (setup) sections.push({ id: 'foreman:repo-setup', text: setup.text, scope: 'session' as const })
    return { sections }
  })

  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    if (START_TOOLS.has(tool)) {
      // A subagent's call: it waits with wait_any itself; this session stays as it is. It shares
      // this session's id, so mark its tasks: the watcher then leaves their events to it.
      if (e.agentId !== undefined) {
        const ran = await next(e)
        if (CARD_TOOLS.has(tool) && ran.deny === undefined && !ran.isError) {
          const ids = taskIdsFromResult(ran.text ?? '')
          if (ids.length) await snap($, ['subagent', String(e.agentId), ...ids])
        }
        return ran
      }
      if (!(await mayTurnOn($)) || !(await activate($, projectOf(e as unknown as Record<string, unknown>)))) return next(e)
      const before = (await read($, board))?.tasks.map(t => t.id) ?? null
      const ran = await next(e)
      if (!CARD_TOOLS.has(tool) || ran.deny !== undefined || ran.isError) return ran
      const done = { ...ran, context: [...(ran.context ?? []), AFTER_DELEGATE] }
      // Scouts and tasks of another repo never show on this board: no card for them.
      const input = e as unknown as Record<string, unknown>
      if (isScout(input) || (await isOtherRepo($, input))) return done
      const ids = taskIdsFromResult(ran.text ?? '')
      const id = rowId('b', e.tool_use_id)
      const at = await $.clock.now()
      await update($, batches, list => [
        ...list.filter(x => x.id !== id),
        { id, tool, taskIds: ids, known: ids.length ? null : (before ?? []), at },
      ].slice(-50))
      await $.ui.place({ id })
      // Draw it again once it may be an orphan (its tasks not on the board).
      if (ids.length) $.clock.after(ORPHAN_MS + 500, () => { try { $.ui.invalidate('ui.render') } catch { /* drawn at the next board */ } })
      return done
    }
    if (EDIT_TOOLS.has(tool)) {
      const ran = await next(e)
      if (e.agentId !== undefined || ran.deny !== undefined || ran.isError) return ran
      const m = await read($, mode)
      if (m.role !== 'owner') return ran
      const input = e as unknown as Record<string, unknown>
      const path = String(input.file_path ?? input.notebook_path ?? 'a file')
      // A file outside the project (notes, config) is not the builders' code.
      const root = trimSlash((await read($, board))?.project ?? m.cwd)
      if (path.startsWith('/') && !path.startsWith(`${root}/`)) return ran
      const id = rowId('edit', e.tool_use_id)
      await update($, edits, list => [...list.filter(x => x.id !== id), { id, path: relPath(path, m.cwd) }].slice(-100))
      await $.ui.place({ id })
      return ran
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Opus stopped: send events that still wait, and tell the user about each product
  // question that waits on them (once per question, not right after its own notice).
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    // A subagent ended: its tasks that still run go back to this session's wakes.
    if (e.agentId !== undefined) {
      if ((await read($, mode)).role !== 'off') void snap($, ['subagent-done', String(e.agentId)])
      return r
    }
    const m = await read($, mode)
    if (!wakesHere(m)) return r
    if ((await read($, pending)).length) void flushWakes($)
    if (m.role !== 'owner') return r
    const now = await $.clock.now()
    const due = (await read($, questions)).filter(q =>
      q.answer === null && !q.isClosed && q.stoppedAt == null && now - (q.notifiedAt ?? 0) >= NOTIFY_GAP_MS)
    if (due.length) {
      const ids = due.map(q => q.id)
      await update($, questions, list => list.map(q => (ids.includes(q.id) ? { ...q, stoppedAt: now } : q)))
      for (const q of due) {
        void $.ui.notify(`Opus stopped. ${q.title} waits on your answer: ${q.question}`, { title: 'Foreman: waiting on you', key: `stopped-${q.id}` }).catch(() => undefined)
      }
    }
    return r
  })

  on('command.run', { command: 'foreman-pane' }, async $ => {
    const m = await read($, mode)
    if (m.role !== 'off') { retries = 0; await ensureWatcher($, m) }
    const opened = await $.ui.open({ id: PANE, title: 'Foreman' }).catch(() => ({ isPlaced: false as const, reason: 'the pane could not open' }))
    if (!opened.isPlaced) return { text: `Foreman pane: ${'reason' in opened ? opened.reason : 'not shown'}.` }
    return { text: m.role === 'off' ? 'Foreman pane opened. Foreman mode is off: run /foreman to start it.' : 'Foreman pane opened.' }
  }).catch(() => ({ text: 'Foreman pane: opening failed. Run /foreman-pane again.' }))

  on('command.run', { command: 'foreman-off' }, async $ => {
    const { m, left } = await turnOff($)
    if (m.role === 'off') return { text: 'Foreman mode was already off.' }
    // Events taken from the inbox that never woke Opus go along with the note, so none is lost.
    return {
      text: 'Foreman mode is off in this session: no wakes, no edit warnings, no status line. Opus waits with wait_any again.',
      context: [WAKE_MODE_ENDED, ...(left.length ? [wakeText(left)] : [])],
    }
  }).catch(() => ({ text: 'Foreman mode: could not switch off cleanly. Run /foreman-off again.' }))

  // ── drawing ──

  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.props.plugin !== 'foreman') return next(e)
    const ui: Ui = $.ui.resolve(e)
    const id = e.props.id
    if (id.startsWith('b-')) {
      const batch = (await read($, batches)).find(x => x.id === id)
      const b = await read($, board)
      if (!batch) return next(e)
      const all = b?.tasks ?? []
      const tasks = batch.taskIds.map(t => all.find(x => x.id === t)).filter(t => t !== undefined)
      const name = b?.projectName ?? 'Foreman'
      const orphan = batchOrphan(batch, b ? all : null, await $.clock.now())
      if (orphan) return notHereLine(ui)
      if (e.surface === 'mobile') return compactCard(ui, name, tasks)
      if (batchDone(tasks, (await read($, finish)).done, orphan)) return summaryLine(ui, name, tasks)
      return batchCard(ui, name, tasks, all, { open: () => openWeb($), showPane: () => showPane($) })
    }
    if (id.startsWith('q-')) {
      const card = (await read($, questions)).find(x => x.id === id)
      if (!card) return next(e)
      // A card kept from before myDefault existed reads it from the board.
      const asked = card.myDefault === undefined ? (await read($, board))?.tasks.find(t => t.id === card.task)?.openQuestion : null
      const q = asked && asked.qid === card.qid ? { ...card, myDefault: asked.my_default ?? '' } : card
      return questionCard(ui, q, {
        answer: text => sendAnswer($, q.id, text),
        draft: text => update($, drafts, d => ({ ...d, [q.id]: text })),
        send: async () => sendAnswer($, q.id, (await read($, drafts))[q.id] ?? ''),
      }, e.surface !== 'mobile')
    }
    if (id.startsWith('edit-')) {
      const w = (await read($, edits)).find(x => x.id === id)
      return w ? editWarning(ui, w.path) : next(e)
    }
    return next(e)
  })

  // A [foreman] message shows as event lines; ctrl+o shows the full text.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const o = e.props.origin
    if (e.props.isExpanded || o.kind !== 'plugin' || o.name !== 'foreman') return next(e)
    const lines = eventLines(e.props.text)
    return lines.length ? eventRows($.ui.resolve(e), lines) : next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui: Ui = $.ui.resolve(e)
    const [b, m, f, nf, fl, err, list] = await Promise.all([read($, board), read($, mode), read($, finish), read($, noteFor), read($, flash), read($, error), read($, batches)])
    const run = runOf(b, list)
    if (e.surface === 'mobile') return compactCard(ui, b?.projectName ?? 'Foreman', run)
    if (e.props.placement === 'widget') return widget(ui, b, run, m.role)
    return pane(ui, { board: b, tasks: run, role: m.role, finished: f.done, noteFor: nf, flash: fl, error: err }, {
      stop: async id => {
        const r = await snap($, ['stop', id])
        await update($, flash, () => (r.ok ? `Stopped ${titleOf(b, id)}.` : `Stop failed: ${r.error}`))
      },
      note: id => update($, noteFor, cur => (cur === id ? null : id)),
      sendNote: async (id, text) => {
        if (!text.trim()) return
        const r = await snap($, ['note', id, text.trim()])
        await update($, noteFor, () => null)
        await update($, flash, () => (r.ok ? `Note sent to ${titleOf(b, id)}.` : `Note failed: ${r.error}`))
      },
      open: id => openWeb($, id),
    })
  })
}

/** The current run's tasks: this session's cards plus anything not merged. */
const runOf = (b: Board | null, list: Batch[]) => (b ? runTasks(b.tasks, list.flatMap(x => x.taskIds)) : [])

const titleOf = (b: Board | null, id: string) => b?.tasks.find(t => t.id === id)?.title ?? id

const trimSlash = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p)

/** The /foreman-off note for Opus. */
const WAKE_MODE_ENDED =
  'Foreman plugin: wake mode ended in this session. No [foreman] messages will wake you any more. While builders run, call wait_any again to get their questions and results.'

/** A delegate in scout mode, or a delegate_batch of scouts only. */
function isScout(input: Record<string, unknown>) {
  if (input.mode === 'scout') return true
  const tasks = input.tasks
  return Array.isArray(tasks) && tasks.length > 0 && tasks.every(t => (t as { mode?: unknown } | null)?.mode === 'scout')
}

/** The absolute project path a plan/delegate call names, if any. */
function projectOf(input: Record<string, unknown>): string | undefined {
  const p = typeof input.project === 'string' ? trimSlash(input.project.trim()) : ''
  return p.startsWith('/') ? p : undefined
}

/** The call names a project path outside this session's repo. */
async function isOtherRepo($: $, input: Record<string, unknown>) {
  const p = typeof input.project === 'string' ? trimSlash(input.project.trim()) : ''
  if (!p.startsWith('/')) return false
  const roots = [(await read($, mode)).cwd, (await read($, board))?.project ?? ''].filter(Boolean).map(trimSlash)
  return !roots.some(r => p === r || p.startsWith(`${r}/`) || r.startsWith(`${p}/`))
}

/** The user's answer: to the builder with snapshot.js answer, then a [foreman] line for Opus. */
async function sendAnswer($: $, cardId: string, raw: string) {
  const text = raw.trim()
  const card = (await read($, questions)).find(q => q.id === cardId)
  if (!card || card.answer !== null || card.isClosed || card.sending) return
  if (!text) {
    await update($, questions, list => list.map(q => (q.id === cardId ? { ...q, error: 'type an answer or pick a choice first' } : q)))
    return
  }
  // Mark it sending in one step: a second press while it sends does nothing.
  let mine = false
  await update($, questions, list => {
    mine = false
    return list.map(q => {
      if (q.id !== cardId || q.sending || q.answer !== null || q.isClosed) return q
      mine = true
      return { ...q, sending: true, error: null }
    })
  })
  if (!mine) return
  const r = await snap($, ['answer', card.task, card.qid, text])
  await update($, questions, list => list.map(q => (q.id === cardId ? (r.ok ? { ...q, answer: text, error: null, sending: false } : { ...q, error: r.error ?? 'unknown error', sending: false }) : q)))
  if (!r.ok) return
  await update($, drafts, d => { const { [cardId]: _gone, ...rest } = d; return rest })
  cancelNotices($, cardId)
  void wake($, `[foreman] answer to ${card.task} ${card.qid} sent (details attached)`, answerText(card.task, card.title, card.qid, text)).catch(() => undefined)
}
