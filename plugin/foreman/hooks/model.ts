// Pure helpers: parsing the watcher's stream, words, marks, waves and texts.
// Nothing here touches `$`, so the tests can call it directly too.
import type { Board, Plan, Task, Totals, UiState } from '../types'

export const NODE = '/opt/homebrew/bin/node'
export const REPO = '/Users/purabola/code/foreman-mcp'
export const SNAP = `${REPO}/src/snapshot.js`
export const WATCH = `${REPO}/src/watch.js`
export const WEB = 'http://127.0.0.1:4319/'
export const PANE = 'foreman'
/** Events that arrive within this time go to Opus in one message. */
export const WAKE_MS = 2000
/** Waits before each new try to wake Opus after a failed one. */
export const WAKE_RETRY_MS = [5000, 15000, 60000]
/** An owner file older than this means no plugin watches the project (src/owner.js FRESH_MS). */
export const FRESH_MS = 2 * 60_000
/** A card whose tasks are still not on the board after this is not a build task of this project. */
export const ORPHAN_MS = 20_000
/** Without a plan, the run counts as finished only this long after the last delegate. */
export const FINISH_QUIET_MS = 30_000
/** Ids of events sent to Opus are kept this long (the watcher replays the last 10 minutes)... */
export const SENT_MS = 15 * 60_000
/** ...and at most this many. */
export const MAX_SENT = 300
/** How long a plan or delegate call waits for the 'turn foreman back on' answer. */
export const ASK_MS = 60_000
export const ASK_ON = 'Turn foreman back on for this session?'
export const TURN_ON = 'Turn on'
export const KEEP_OFF = 'Keep off'

/** The marks and theme keys of each state: colour is never the only signal. */
export const MARK: Record<UiState, string> = {
  asking: '?', building: '●', review: '◆', merged: '✓', failed: '✕', queued: '○',
}
export const HUE: Record<UiState, 'warning' | 'claude' | 'suggestion' | 'success' | 'error' | 'inactive'> = {
  asking: 'warning', building: 'claude', review: 'suggestion', merged: 'success', failed: 'error', queued: 'inactive',
}
const COUNT_WORD: Record<UiState, string> = {
  asking: 'asking', building: 'building', review: 'to review', merged: 'merged', queued: 'queued', failed: 'failed',
}
export const ORDER: UiState[] = ['asking', 'building', 'review', 'merged', 'queued', 'failed']

/** The system prompt section and the skill's addition. The heading is fixed: the foreman skill looks for it. */
export const WAIT_MODE = [
  'Foreman plugin is active',
  '',
  'The foreman plugin watches the builders of this project for you.',
  '- After you delegate (delegate or delegate_batch), end your turn. Do not call wait_any.',
  '- Messages that start with [foreman] carry builder events (DONE, questions, STALLED, failures). They can arrive in the middle of a turn. Handle them, then continue with what the user asked.',
  '- Answer technical builder questions yourself with answer. Pass product questions (what the user wants) to the user with mcp__foreman__ask_user: the plugin shows them an answer card and tells you their answer.',
].join('\n')

/** Context after a delegate call, for a thread whose system prompt predates activation. */
export const AFTER_DELEGATE =
  'Foreman plugin is active: it watches these builders and wakes you with a [foreman] message for each event. End your turn now unless other work is left. Do not call wait_any.'

export const fmtCost = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`
export const fmtMin = (m: number) => (m < 1 ? '<1 min' : `${Math.round(m)} min`)

/**
 * The tasks of the current run: those this session's cards hold, plus every
 * task of the project that is not merged (work started elsewhere still shows).
 * Older merged tasks are history and are left out of every count.
 */
export function runTasks(tasks: Task[], batchIds: Iterable<string>): Task[] {
  const mine = new Set(batchIds)
  return tasks.filter(t => mine.has(t.id) || t.ui !== 'merged')
}

/** Counts and builder dollars of a set of tasks, in the board's totals shape. */
export function totalsOf(tasks: Task[]): Totals {
  return { ...countBy(tasks), cost: Math.round(sumCost(tasks) * 1e6) / 1e6 }
}

/** The status line: counts that are not zero, then builder dollars. */
export function statusText(totals: Totals | undefined, role: 'owner' | 'peer' | 'off' = 'owner') {
  if (!totals) return role === 'peer' ? 'foreman · read-only' : 'foreman · starting'
  const parts = ORDER.filter(s => (totals[s] ?? 0) > 0).map(s => `${totals[s]} ${COUNT_WORD[s]}`)
  const line = parts.length ? `${parts.join(' · ')} · ${fmtCost(totals.cost)}` : `no builders yet · ${fmtCost(totals.cost)}`
  return role === 'peer' ? `${line} · read-only` : line
}

/** NDJSON arrives in pieces, not lines: keep the tail until its newline comes. */
export function splitLines(rest: string, chunk: string): { lines: string[]; rest: string } {
  const all = (rest + chunk).split('\n')
  const tail = all.pop() ?? ''
  return { lines: all.map(l => l.trim()).filter(Boolean), rest: tail }
}

export type WatchLine =
  | Board
  | { type: 'events' | 'replay'; text: string; events: unknown[] }
  | { type: 'error'; message: string }

export function parseLine(line: string): WatchLine | null {
  let v: unknown
  try { v = JSON.parse(line) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.type === 'board' && Array.isArray(o.tasks)) return o as unknown as Board
  if ((o.type === 'events' || o.type === 'replay') && typeof o.text === 'string') return { type: o.type, text: o.text, events: Array.isArray(o.events) ? o.events : [] }
  if (o.type === 'error') return { type: 'error', message: String(o.message ?? 'unknown error') }
  return null
}

/** The id of each event of an events or replay line; null where it has none. */
export function eventIds(events: unknown[]): (string | null)[] {
  return events.map(e => {
    const id = e && typeof e === 'object' ? (e as { id?: unknown }).id : undefined
    return typeof id === 'string' && id ? id : typeof id === 'number' ? String(id) : null
  })
}

const EVENT_SEP = '\n\n---\n\n'
/** Where the open questions block starts after the events (src/events.js openQuestionsText). */
const QUESTIONS_BLOCK = /\n\n(?=OPEN QUESTIONS \(not answered yet\):\n|WAITING FOR THE USER \(do not answer\):\n)/

/**
 * The events text of only the events at `keep`, in the wait_any format (src/events.js
 * eventsText: the events joined by `---`, then the open questions block). The text is
 * split only when it holds exactly one part per event and each part's first line names
 * that event's task; otherwise the whole text comes back.
 */
export function eventsSubset(text: string, events: unknown[], keep: ReadonlySet<number>): string {
  if (keep.size >= events.length) return text
  const at = QUESTIONS_BLOCK.exec(text)
  const head = at ? text.slice(0, at.index) : text
  const block = at ? text.slice(at.index + 2) : ''
  const parts = head.split(EVENT_SEP)
  if (parts.length !== events.length) return text
  const taskOf = (e: unknown) => (e && typeof e === 'object' ? String((e as { task?: unknown }).task ?? '') : '')
  if (!parts.every((p, i) => { const task = taskOf(events[i]); return task !== '' && (p.split('\n')[0] ?? '').includes(task) })) return text
  const kept = parts.filter((_, i) => keep.has(i))
  return [kept.join(EVENT_SEP), block].filter(Boolean).join('\n\n')
}

/** Task ids in a delegate or delegate_batch result ("key → tmxe55zuh", "tmxe55zuh  started  Title"). */
export function taskIdsFromResult(text: string): string[] {
  const ids: string[] = []
  const add = (id: string | undefined) => { if (id && !ids.includes(id)) ids.push(id) }
  for (const m of text.matchAll(/→\s*(t[a-z0-9]{4,})\b/g)) add(m[1])
  for (const m of text.matchAll(/^(t[a-z0-9]{4,}) {2}(?:started|queued)/gm)) add(m[1])
  return ids
}

/** A row id for `$.ui.place`: letters, digits, `_` and `-`, at most 64. */
export function rowId(...parts: string[]) {
  return parts.join('-').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
}

export function relPath(path: string, cwd: string) {
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`
  return path.startsWith(base) ? path.slice(base.length) : path
}

/** The state word on a row's first line. */
export function stateWord(t: Task) {
  if (t.ui === 'asking') return t.openQuestion?.forUser ? 'asking you' : 'asking Opus'
  if (t.ui === 'failed') return t.stalled ? 'stalled' : t.state === 'stopped' ? 'stopped' : 'failed'
  return COUNT_WORD[t.ui]
}

/** A row's second line: last step · time · cost, as the mock-up words it per state. */
export function stepLine(t: Task) {
  const step = (t.lastStep || t.progress || '').replace(/\s+/g, ' ').trim()
  const min = fmtMin(t.minutes)
  switch (t.ui) {
    case 'merged': return [t.mergeCommit ? `merged ${t.mergeCommit}` : 'merged', min].join(' · ')
    case 'asking': return [`asks: ${t.openQuestion?.question.replace(/\s+/g, ' ') ?? ''}`, min].join(' · ')
    case 'building': return [step || 'starting', min, fmtCost(t.cost)].join(' · ')
    case 'review': return ['done', ...(t.progress ? [t.progress] : []), 'waiting for Opus', min].join(' · ')
    case 'queued': return 'queued'
    case 'failed': return [t.stalled ? 'no step for a while' : t.state, ...(step ? [step] : []), min, fmtCost(t.cost)].join(' · ')
  }
}

export type Wave = { n: number; after: string; tasks: Task[] }

/**
 * Waves of a batch: a task's wave is its dependency depth inside the batch
 * (depends_on). Wave 1 starts at once or after work outside the batch.
 */
export function waves(batch: Task[], all: Task[]): Wave[] {
  const inBatch = new Map(batch.map(t => [t.id, t]))
  const byId = new Map(all.map(t => [t.id, t]))
  const depth = new Map<string, number>()
  const depthOf = (t: Task, seen: Set<string>): number => {
    const known = depth.get(t.id)
    if (known !== undefined) return known
    if (seen.has(t.id)) return 0
    seen.add(t.id)
    const deps = t.depends_on.map(id => inBatch.get(id)).filter((d): d is Task => d !== undefined)
    const d = deps.length ? 1 + Math.max(...deps.map(x => depthOf(x, seen))) : 0
    depth.set(t.id, d)
    return d
  }
  for (const t of batch) depthOf(t, new Set())
  const out: Wave[] = []
  for (const t of batch) {
    const n = (depth.get(t.id) ?? 0) + 1
    let w = out.find(x => x.n === n)
    if (!w) { w = { n, after: '', tasks: [] }; out.push(w) }
    w.tasks.push(t)
  }
  out.sort((a, b) => a.n - b.n)
  for (const w of out) {
    const deps = [...new Set(w.tasks.flatMap(t => t.depends_on))]
      .map(id => byId.get(id)?.title ?? id)
    if (deps.length) w.after = deps.length === 1 ? `after ${deps[0]}` : `after ${deps[0]} and ${deps.length - 1} more`
  }
  return out
}

/** Wall time of a set of tasks, in whole minutes: first start to last end. */
export function spanMinutes(tasks: Task[]) {
  let first = Infinity
  let last = -Infinity
  for (const t of tasks) {
    const start = t.startedAt ? Date.parse(t.startedAt) : NaN
    if (!Number.isFinite(start)) continue
    first = Math.min(first, start)
    last = Math.max(last, start + t.minutes * 60000)
  }
  return Number.isFinite(first) ? Math.max(0, Math.floor((last - first) / 60000)) : 0
}

export const sumCost = (tasks: Task[]) => tasks.reduce((s, t) => s + (t.cost || 0), 0)

export function countBy(tasks: Task[]): Record<UiState, number> {
  const c = { asking: 0, building: 0, review: 0, merged: 0, queued: 0, failed: 0 }
  for (const t of tasks) c[t.ui] += 1
  return c
}

/**
 * A batch is finished when all its tasks are merged, or the plan finished and none of its tasks is still at work.
 * A card whose tasks never came to the board (orphan) counts as finished too.
 */
export const batchDone = (tasks: Task[], planFinished: boolean, orphan = false) =>
  orphan || (tasks.length > 0 && tasks.every(t => t.ui === 'merged' || (planFinished && t.ui === 'failed')))

/** A card that names task ids, none of them on the board ORPHAN_MS after it was placed (a scout, another repo). */
export function batchOrphan(batch: { taskIds: string[]; at: number }, board: Task[] | null, now: number) {
  if (!board || !batch.taskIds.length || now - batch.at < ORPHAN_MS) return false
  return !batch.taskIds.some(id => board.some(t => t.id === id))
}

/** True when the owner file the board shows was refreshed in the last FRESH_MS. */
export function ownerFresh(owner: { at: string } | null, now: number) {
  if (!owner) return false
  const t = Date.parse(owner.at)
  return Number.isFinite(t) && now - t < FRESH_MS
}

/** A task that still runs or waits: the run is not finished while one is left. */
const isActive = (t: Task) => t.ui === 'queued' || t.ui === 'building' || t.ui === 'review' || t.ui === 'asking'

/** The collapsed card: "Ballast · 6 tasks merged · builders $0.28 · 19 min". */
export function summaryText(name: string, tasks: Task[]) {
  const merged = tasks.filter(t => t.ui === 'merged').length
  const what = merged === tasks.length ? `${merged} task${merged === 1 ? '' : 's'} merged` : `${merged} of ${tasks.length} tasks merged`
  return `${name} · ${what} · builders ${fmtCost(sumCost(tasks))} · ${fmtMin(spanMinutes(tasks))}`
}

export function planCounts(plan: Plan | null) {
  const steps = plan?.steps.filter(s => s.status !== 'dropped') ?? []
  return { done: steps.filter(s => s.status === 'done').length, total: steps.length }
}

/**
 * Finished: every plan step done (or dropped, one done at least) and no task left at work;
 * without a plan, one task of the run merged at least and none left at work.
 */
export function isFinished(b: Board, run: Task[]) {
  if (run.some(isActive)) return false
  const { done, total } = planCounts(b.plan)
  if (b.plan && b.plan.steps.length) return total > 0 && done === total
  return run.some(t => t.ui === 'merged')
}

/** Without plan steps, the finish waits FINISH_QUIET_MS after the last delegate. */
export const hasPlan = (b: Board) => Boolean(b.plan && b.plan.steps.length)

/** The wake message: the events text wait_any would have returned, behind one instruction line. */
export function wakeText(chunks: string[]) {
  return [
    '[foreman] Builder events arrived. Handle them (answer technical questions with answer, pass product questions to the user with mcp__foreman__ask_user, review DONE tasks), then return to what the user asked.',
    '',
    chunks.join('\n\n---\n\n'),
  ].join('\n')
}

export function answerText(task: string, title: string, qid: string, answer: string) {
  return `[foreman] The user answered product question ${qid} from ${task} (${title}): "${answer}". The answer already went to the builder; do not answer it again. Continue with what you were doing.`
}

const PHRASE: Record<string, string> = {
  DONE: 'is done. Opus is reviewing it.',
  QUESTION: 'asks Opus a question.',
  STALLED: 'has stalled.',
  FAILED: 'failed.',
  STOPPED: 'stopped.',
  USER: 'you acted on it.',
}

/** The chat's event lines for a [foreman] message: who, and what happened. */
export function eventLines(text: string): { title: string; phrase: string }[] {
  if (!text.startsWith('[foreman]')) return []
  const answered = /^\[foreman\] The user answered product question \S+ from \S+ \((.*?)\): "([\s\S]*)"\. The answer/.exec(text)
  if (answered) return [{ title: answered[1] ?? '', phrase: `got your answer: ${answered[2] ?? ''}` }]
  const out: { title: string; phrase: string }[] = []
  // The title ends at the ')' before ':', the line end or ' —': a title may hold ')' itself.
  for (const m of text.matchAll(/^(DONE|QUESTION from|USER ACTION on|[A-Z_]+) (t[a-z0-9]+) \((.*?)\)(?::|$| —)/gm)) {
    const kind = (m[1] ?? '').split(' ')[0] ?? ''
    if (out.some(o => o.title === m[3] && o.phrase === (PHRASE[kind] ?? ''))) continue
    out.push({ title: m[3] || m[2] || '', phrase: PHRASE[kind] ?? `${kind.toLowerCase().replace(/_/g, ' ')}.` })
  }
  return out
}
