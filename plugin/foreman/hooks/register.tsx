// Foreman in Claude Code: shows the builders (batch cards, answer cards, a pane,
// a status line) and wakes Opus when builders need it. See README.md and
// docs/plugin-design.md. Off until /foreman or a plan/delegate call: no timers
// and no processes then, only a few file reads at session start.
import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register, Timer } from 'claude-code'

import type { Batch, Board, EditWarning, Finish, Mode, QuestionCard, Role } from '../types'
import {
  batchCard, compactCard, editWarning, eventRows, pane, questionCard, summaryLine, widget,
  type Ui,
} from './draw'
import {
  AFTER_DELEGATE, NODE, PANE, SNAP, WAIT_MODE, WAKE_MS, WATCH, WEB, answerText, batchDone, eventLines,
  isFinished, parseLine, relPath, rowId, runTasks, splitLines, statusText, summaryText, taskIdsFromResult, totalsOf, wakeText,
} from './model'

type $ = EngineInterface

// ── session state: $.state atoms, which outlive a reload (change a shape tag when fields change) ──
const OFF: Mode = { role: 'off', cwd: '', session: '', since: 0 }

const mode = atom({ plugin: 'foreman', key: 'mode' } as const, OFF, { shape: 'mode-1' })
const board = atom({ plugin: 'foreman', key: 'board' } as const, null as Board | null, { shape: 'board-1' })
const batches = atom({ plugin: 'foreman', key: 'batches' } as const, [] as Batch[], { shape: 'batches-1' })
const questions = atom({ plugin: 'foreman', key: 'questions' } as const, [] as QuestionCard[], { shape: 'questions-1' })
const edits = atom({ plugin: 'foreman', key: 'edits' } as const, [] as EditWarning[], { shape: 'edits-1' })
/** Events text the watcher printed that has not reached Opus yet. */
const pending = atom({ plugin: 'foreman', key: 'pending' } as const, [] as string[], { shape: 'pending-1' })
const finish = atom({ plugin: 'foreman', key: 'finish' } as const, { seen: false, last: false, done: false } as Finish, { shape: 'finish-2' })
/** The task whose note field is open in the pane. */
const noteFor = atom({ plugin: 'foreman', key: 'noteFor' } as const, null as string | null)
/** The last pane action's result, one line. */
const flash = atom({ plugin: 'foreman', key: 'flash' } as const, null as string | null)
/** The watcher's last error, one line. */
const error = atom({ plugin: 'foreman', key: 'error' } as const, null as string | null)

const START_TOOLS = new Set(['mcp__foreman__plan', 'mcp__foreman__delegate', 'mcp__foreman__delegate_batch'])
const CARD_TOOLS = new Set(['mcp__foreman__delegate', 'mcp__foreman__delegate_batch'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const MAX_RETRIES = 3

// ── module state (a reload starts it over; session.start re-attaches) ──
let watcher: { token: Child; role: Role } | null = null
let activating: Promise<boolean> | null = null
let lastBoardJson = ''
let wakeTimer: Timer | null = null
let retryTimer: Timer | null = null
let retries = 0
const drafts = new Map<string, string>()

type SnapResult = { ok: boolean; error?: string; [k: string]: unknown }

async function snap($: $, args: string[]): Promise<SnapResult> {
  try {
    const r = await $.process.run([NODE, SNAP, ...args], { timeoutMs: 30000 })
    const out = JSON.parse(r.stdout || '{}') as SnapResult
    return typeof out.ok === 'boolean' ? out : { ok: false, error: (r.stderr || r.stdout || 'no answer').slice(0, 300) }
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message ?? err).slice(0, 300) }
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

async function startWatcher($: $, m: Mode) {
  if (m.role === 'off') return
  if (watcher && watcher.role === m.role) return
  stopWatcher($)
  const argv = [NODE, WATCH, '--project', m.cwd, '--session', m.session, ...(m.role === 'owner' ? ['--consume'] : [])]
  try {
    const { token } = await $.process.open({ argv, cwd: m.cwd })
    const w = { token, role: m.role }
    watcher = w
    void pump($, w)
  } catch (err) {
    await update($, error, () => `Could not start the foreman watcher: ${String((err as Error)?.message ?? err).slice(0, 200)}`)
  }
}

async function pump($: $, w: { token: Child; role: Role }) {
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
      try { await onLine($, w.role, line) } catch (err) { $.ui.log(`foreman: ${String(err)}`, { to: 'debug' }) }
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
async function onLine($: $, role: Role, line: string) {
  const msg = parseLine(line)
  if (!msg) return
  retries = 0
  if (msg.type === 'board') await onBoard($, msg)
  else if (msg.type === 'events') { if (role === 'owner') await queueWake($, msg.text) }
  else await update($, error, () => msg.message)
}

async function onBoard($: $, b: Board) {
  const json = JSON.stringify(b)
  if (json !== lastBoardJson) {
    lastBoardJson = json
    await update($, board, () => b)
  }
  const m = await read($, mode)
  if (m.role === 'off') return
  if ((await read($, error)) !== null) await update($, error, () => null)
  if (m.role !== 'owner') {
    $.ui.status(statusText(totalsOf(runOf(b, [])), m.role))
    return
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
  $.ui.status(statusText(totalsOf(run), m.role))

  await syncQuestions($, b)

  // A plan already finished at activation is no news: only a change counts.
  const last = isFinished(b, run)
  const f = await read($, finish)
  if (!f.seen) await update($, finish, () => ({ seen: true, last, done: false }))
  else if (f.last !== last) {
    await update($, finish, () => ({ seen: true, last, done: last }))
    if (last) void $.ui.notify(`Plan finished. ${summaryText(b.projectName, run)}`, { title: 'Foreman', key: 'finished' }).catch(() => undefined)
  }
}

/** A card per product question (forUser), once per qid; a card whose question closed says so. */
async function syncQuestions($: $, b: Board) {
  const cards = await read($, questions)
  const open = b.tasks.filter(t => t.openQuestion?.forUser)
  const fresh: QuestionCard[] = []
  for (const t of open) {
    const q = t.openQuestion
    if (!q) continue
    const id = rowId('q', t.id, q.qid)
    if (cards.some(c => c.id === id)) continue
    fresh.push({
      id, task: t.id, qid: q.qid, title: t.title, question: q.question, context: q.context ?? '',
      choices: q.choices?.length ? q.choices : q.options, answer: null, isClosed: false, error: null,
    })
  }
  const stillOpen = new Set(open.map(t => rowId('q', t.id, t.openQuestion?.qid ?? '')))
  const closing = cards.filter(c => c.answer === null && !c.isClosed && !stillOpen.has(c.id)).map(c => c.id)
  if (!fresh.length && !closing.length) return
  await update($, questions, cur => [
    ...cur.map(c => (closing.includes(c.id) ? { ...c, isClosed: true } : c)),
    ...fresh,
  ].slice(-50))
  for (const q of fresh) {
    await $.ui.place({ id: q.id })
    void $.ui.notify(`${q.title} asks: ${q.question}`, { title: 'Foreman: a product question for you', key: q.id }).catch(() => undefined)
  }
}

// ── wakes ──

async function queueWake($: $, text: string) {
  await update($, pending, list => [...list, text])
  if (!wakeTimer) wakeTimer = $.clock.after(WAKE_MS, () => { wakeTimer = null; void flushWakes($) })
}

async function flushWakes($: $) {
  const list = await read($, pending)
  if (!list.length) return
  await update($, pending, () => [])
  if ((await read($, mode)).role !== 'owner') return
  try {
    await $.prompt.submit({ text: wakeText(list), wait: false })
  } catch (err) {
    await update($, pending, cur => [...list, ...cur])
    await update($, error, () => `Could not wake Opus: ${String((err as Error)?.message ?? err).slice(0, 200)}`)
  }
}

// ── turning foreman mode on and off ──

/** Owner mode for this session: claim the project, open the pane, start the watcher. */
function activate($: $): Promise<boolean> {
  if (activating) return activating
  activating = (async () => {
    const cur = await read($, mode)
    if (cur.role === 'owner') { await ensureWatcher($, cur); return true }
    const cwd = await $.session.cwd()
    const session = await $.session.id()
    const r = await snap($, ['own', cwd, session])
    if (!r.ok) {
      $.ui.toast(`foreman: could not claim this project: ${r.error ?? 'unknown error'}`)
      return false
    }
    stopWatcher($)
    const m: Mode = { role: 'owner', cwd, session, since: Date.now() }
    await update($, mode, () => m)
    await update($, finish, () => ({ seen: false, last: false, done: false }))
    await update($, error, () => null)
    retries = 0
    $.ui.status(statusText(undefined))
    void showPane($)
    await ensureWatcher($, m)
    return true
  })().finally(() => { activating = null })
  return activating
}

async function turnOff($: $) {
  const m = await read($, mode)
  stopWatcher($)
  wakeTimer?.cancel()
  wakeTimer = null
  await update($, mode, () => OFF)
  await update($, pending, () => [])
  await update($, noteFor, () => null)
  $.ui.status(undefined)
  await $.ui.close({ id: PANE }).catch(() => undefined)
  if (m.role === 'owner') await snap($, ['disown', m.cwd, m.session])
  return m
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
    const o = JSON.parse(await $.fs.read(`${home}/owners/${key}.json`)) as { session?: string; at?: string }
    const age = (await $.clock.now()) - Date.parse(String(o.at))
    return typeof o.session === 'string' && o.session !== (await $.session.id()) && age < 2 * 60_000
  } catch {
    return false
  }
}

// ── hooks ──

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'foreman-pane', description: 'Show the foreman pane: the plan and the builders' })
    await $.command.register({ name: 'foreman-off', description: 'End foreman mode in this session: no wakes, no warnings, the pane closes' })
    const m = await read($, mode)
    if (m.role === 'owner') {
      // A reload ended the watcher: claim again and re-attach; send what waited.
      await snap($, ['own', m.cwd, m.session])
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
        }
      })().catch(() => undefined)
    }
    return started
  })

  // /foreman, typed or called by the model, turns foreman mode on.
  on('skill.prompt', { skill: 'foreman' }, async ($, e, next) => {
    const isOn = await activate($)
    const r = await next(e)
    return isOn ? { text: `${r.text}\n\n${WAIT_MODE}` } : r
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'foreman') void activate($)
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if ((await read($, mode)).role !== 'owner') return r
    return { sections: [...r.sections.filter(s => s.id !== 'foreman:wait-mode'), { id: 'foreman:wait-mode', text: WAIT_MODE, scope: 'session' as const }] }
  })

  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    if (START_TOOLS.has(tool)) {
      if (!(await activate($))) return next(e)
      const before = (await read($, board))?.tasks.map(t => t.id) ?? null
      const ran = await next(e)
      if (!CARD_TOOLS.has(tool) || ran.deny !== undefined || ran.isError) return ran
      const ids = taskIdsFromResult(ran.text ?? '')
      const id = rowId('b', e.tool_use_id)
      await update($, batches, list => [
        ...list.filter(x => x.id !== id),
        { id, tool, taskIds: ids, known: ids.length ? null : (before ?? []), at: Date.now() },
      ].slice(-50))
      await $.ui.place({ id })
      return { ...ran, context: [...(ran.context ?? []), AFTER_DELEGATE] }
    }
    if (EDIT_TOOLS.has(tool)) {
      const ran = await next(e)
      if (e.agentId !== undefined || ran.deny !== undefined) return ran
      const m = await read($, mode)
      if (m.role !== 'owner') return ran
      const input = e as unknown as Record<string, unknown>
      const path = String(input.file_path ?? input.notebook_path ?? 'a file')
      const id = rowId('edit', e.tool_use_id)
      await update($, edits, list => [...list.filter(x => x.id !== id), { id, path: relPath(path, m.cwd) }].slice(-100))
      await $.ui.place({ id })
      return ran
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Opus stopped while a builder waits on the user: tell them.
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined || (await read($, mode)).role !== 'owner') return r
    const waiting = (await read($, questions)).filter(q => q.answer === null && !q.isClosed)
    if (waiting.length) {
      const q = waiting[0]!
      void $.ui.notify(`Opus stopped. ${q.title} waits on your answer: ${q.question}`, { title: 'Foreman: waiting on you', key: `stopped-${q.id}` }).catch(() => undefined)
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
    const m = await turnOff($)
    return { text: m.role === 'off' ? 'Foreman mode was already off.' : 'Foreman mode is off in this session: no wakes, no edit warnings, no status line.' }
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
      if (e.surface === 'mobile') return compactCard(ui, name, tasks)
      if (batchDone(tasks, (await read($, finish)).done)) return summaryLine(ui, name, tasks)
      return batchCard(ui, name, tasks, all, { open: () => openWeb($), showPane: () => showPane($) })
    }
    if (id.startsWith('q-')) {
      const q = (await read($, questions)).find(x => x.id === id)
      if (!q) return next(e)
      return questionCard(ui, q, {
        answer: text => sendAnswer($, q.id, text),
        draft: text => { drafts.set(q.id, text) },
        send: () => sendAnswer($, q.id, drafts.get(q.id) ?? ''),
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

/** The user's answer: to the builder with snapshot.js answer, then a [foreman] line for Opus. */
async function sendAnswer($: $, cardId: string, raw: string) {
  const text = raw.trim()
  const card = (await read($, questions)).find(q => q.id === cardId)
  if (!card || card.answer !== null || card.isClosed) return
  if (!text) {
    await update($, questions, list => list.map(q => (q.id === cardId ? { ...q, error: 'type an answer or pick a choice first' } : q)))
    return
  }
  const r = await snap($, ['answer', card.task, card.qid, text])
  await update($, questions, list => list.map(q => (q.id === cardId ? (r.ok ? { ...q, answer: text, error: null } : { ...q, error: r.error ?? 'unknown error' }) : q)))
  if (!r.ok) return
  drafts.delete(cardId)
  void $.ui.cancelNotify(cardId).catch(() => undefined)
  void $.prompt.submit({ text: answerText(card.task, card.title, card.qid, text), wait: false }).catch(() => undefined)
}
