// Test fixtures: lines as src/watch.js prints them (NDJSON), and the engine
// stand-ins every test uses. Sample data from the Ballast run in the mock-up.
import type { On } from 'claude-code'
import { mock } from 'claude-code/testing'

import type { Board, Task } from '../types'

const task = (t: Partial<Task> & Pick<Task, 'id' | 'title' | 'ui' | 'state'>): Task => ({
  kind: 'logic', mode: 'build', plan_step: null, depends_on: [], startedAt: '2026-12-09T11:50:00.000Z', endedAt: null,
  minutes: 0, cost: 0, progress: '', lastStep: '', openQuestion: null, stalled: false, mergeCommit: null, ...t,
})

/** Merged before the batch: wave 1 waits on it. */
export const INTERFACE = task({ id: 'tifc0001', title: 'Interface and contract', ui: 'merged', state: 'merged', minutes: 2, cost: 0.01, mergeCommit: '1a2b3c4' })

export const BATCH_TASKS: Task[] = [
  task({ id: 'tshared01', title: 'Shared types and stub modules', ui: 'merged', state: 'merged', depends_on: ['tifc0001'], minutes: 0, cost: 0.02, mergeCommit: '70385f4', endedAt: '2026-12-09T11:50:30.000Z' }),
  task({
    id: 'tcli00001', title: 'Client server, device client, CLI', ui: 'asking', state: 'running', depends_on: ['tifc0001'], minutes: 3, cost: 0.04,
    openQuestion: { qid: 'q1', question: 'Should `ballast hold 101` clamp to 100, or refuse with E_BAD_ARGS?', options: ['Refuse with E_BAD_ARGS', 'Clamp to 100'], my_default: 'Refuse with E_BAD_ARGS', forUser: true, context: 'SPEC.md §6 says targets are 20 to 100 and is silent on what to do outside that range.' },
  }),
  task({ id: 'tdaemon01', title: 'Daemon core and entry point', ui: 'building', state: 'running', depends_on: ['tifc0001'], minutes: 6, cost: 0.06, lastStep: 'npm test · 41 of 58 passing' }),
  task({ id: 'tsched001', title: 'Schedule math and persistence', ui: 'review', state: 'done', depends_on: ['tifc0001'], minutes: 1, cost: 0.03, progress: '37 tests pass' }),
  task({ id: 'te2e00001', title: 'E2E: policy, device errors, clock', ui: 'queued', state: 'queued', depends_on: ['tdaemon01'], startedAt: null }),
  task({ id: 'te2e00002', title: 'E2E: schedule, persistence, CLI', ui: 'queued', state: 'queued', depends_on: ['tdaemon01'], startedAt: null }),
]

const totalsOf = (tasks: Task[]) => {
  const t = { asking: 0, building: 0, review: 0, merged: 0, queued: 0, failed: 0, cost: 0 }
  for (const x of tasks) { t[x.ui] += 1; t.cost += x.cost }
  t.cost = Math.round(t.cost * 1e6) / 1e6
  return t
}

export function boardOf(tasks: Task[], steps = ['doing', 'todo']): Board {
  return {
    type: 'board', project: '/repo', projectName: 'Ballast',
    plan: { goal: 'Build Ballast from SPEC.md', steps: [
      { id: 's1', title: 'Shared types', status: 'done' },
      { id: 's2', title: 'Daemon, client and CLI', status: steps[0] ?? 'doing' },
      { id: 's3', title: 'End-to-end checks', status: steps[1] ?? 'todo' },
    ] },
    tasks, totals: totalsOf(tasks), owner: { session: 'ses-1', at: '2026-12-09T12:00:00.000Z' },
  }
}

/** Merged in earlier runs: history, which no count may include. */
export const HISTORY: Task[] = [1, 2, 3].map(i => task({ id: `told0000${i}`, title: `Old task ${i}`, ui: 'merged', state: 'merged', cost: 1, minutes: 5, mergeCommit: `old000${i}` }))

export const BOARD = boardOf([...HISTORY, INTERFACE, ...BATCH_TASKS])
/** Every task merged and every plan step done. */
export const FINISHED = boardOf([...HISTORY, INTERFACE, ...BATCH_TASKS].map(t => ({ ...t, ui: 'merged' as const, state: 'merged', openQuestion: null, minutes: t.minutes || 2 })), ['done', 'done'])

export const line = (v: unknown) => `${JSON.stringify(v)}\n`
export const BOARD_LINE = line(BOARD)
export const FINISHED_LINE = line(FINISHED)
export const EVENTS_DONE = line({
  type: 'events', events: [{ id: 'e1', task: 'tsched001', kind: 'done' }],
  text: 'DONE tsched001 (Schedule math and persistence)\nSummary: schedule math done\nRisks: -\nDefaults taken without your answer: none\n→ call result("tsched001") to review.',
})
export const EVENTS_QUESTION = line({
  type: 'events', events: [{ id: 'e2', task: 'tcli00001', kind: 'question', qid: 'q1' }],
  text: 'QUESTION from tcli00001 (Client server, device client, CLI) — question_id q1\nShould `ballast hold 101` clamp to 100?\nOptions: Refuse | Clamp\nBuilder\'s default: Refuse\n→ answer(task_id="tcli00001", question_id="q1", text=...)',
})

/** What delegate_batch answers (src/server.js). */
export const BATCH_RESULT = [
  'key → task',
  ...BATCH_TASKS.map((t, i) => `k${i} → ${t.id}`),
  '',
  ...BATCH_TASKS.map(t => `${t.id}  ${t.ui === 'queued' ? 'queued — waits for tdaemon01' : 'started'}  ${t.title}`),
  'Call wait_any.',
].join('\n')

export type Record = {
  status: (string | undefined)[]
  placed: string[]
  opened: string[]
  closed: string[]
  notified: { text: string; title?: string }[]
  submitted: { text: string; wait: boolean; context?: string[]; origin?: unknown }[]
  runs: string[][]
  watchers: string[][]
  ended: number
  toasts: string[]
  cancelled: string[]
}

/** What a test can change while it runs: the session id, snapshot.js and prompt.submit answers. */
export type Control = {
  sessionId: string
  /** snapshot.js's answer for one argv; ok by default. */
  snap: (argv: string[]) => unknown
  /** prompt.submit's answer: the entered prompt by default, or { drop }. */
  submit: (text: string) => { text: string } | { drop: string }
}

/**
 * The engine beneath the plugin: a session in /repo, snapshot.js answering ok,
 * and a watcher whose output the test feeds line by line.
 */
export function engine(on: On) {
  const rec: Record = { status: [], placed: [], opened: [], closed: [], notified: [], submitted: [], runs: [], watchers: [], ended: 0, toasts: [], cancelled: [] }
  const ctl: Control = { sessionId: 'ses-1', snap: () => ({ ok: true, msg: 'ok' }), submit: text => ({ text }) }
  const clock = mock.clock(on, { now: Date.parse('2026-12-09T12:00:00.000Z') })
  let queue: string[] = []
  let ended = false
  let wake: (() => void) | null = null

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: ctl.sessionId }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('process.run', async (_, e) => {
    rec.runs.push([...e.argv])
    const out = await ctl.snap([...e.argv])
    return { value: { exitCode: 0, stdout: JSON.stringify(out), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.open', (_, e) => {
    rec.watchers.push([...e.argv])
    queue = []
    ended = false
    return { value: {} }
  })
  on('process.read', async () => {
    while (!queue.length && !ended) await new Promise<void>(r => { wake = r })
    const text = queue.shift()
    return { value: text === undefined ? { exit: { code: 0, signal: null } } : { stream: 'stdout' as const, text } }
  })
  on('process.end', () => { rec.ended += 1; ended = true; wake?.(); return { value: undefined } })
  on('process.close', () => { ended = true; wake?.(); return { value: undefined } })
  on('ui.status', (_, e) => { rec.status.push(e.text); return { value: undefined } })
  on('ui.place', (_, e) => { rec.placed.push(e.id); return { value: { isPlaced: true as const, requestId: `row-${e.id}` } } })
  on('ui.open', (_, e) => { rec.opened.push(e.id); return { value: { isPlaced: true as const } } })
  on('ui.close', (_, e) => { rec.closed.push(e.id); return { value: undefined } })
  on('ui.toast', (_, e) => { rec.toasts.push(e.text); return { value: undefined } })
  on('ui.log', () => ({ value: undefined }))
  on('ui.notify', (_, e) => { rec.notified.push({ text: e.text, title: e.title }); return { value: { isSent: true as const, channel: 'client' } } })
  on('ui.cancelNotify', (_, e) => { rec.cancelled.push(e.key); return { value: { isSent: true } } })
  on('prompt.submit', (_, e) => {
    const r = ctl.submit(e.text)
    if (!('drop' in r)) rec.submitted.push({
      text: e.text, wait: e.wait,
      context: e.context ? [...e.context] : undefined,
      origin: e.origin,
    })
    return r
  })
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude Code.', scope: 'shared' as const }] }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  /** Feeds watcher output (pieces, not lines), then lets the plugin handle it. */
  const push = async (...pieces: string[]) => {
    queue.push(...pieces)
    wake?.()
    await clock.settle()
  }
  /** The watcher process ends by itself (a crash, say). */
  const exit = async () => {
    ended = true
    wake?.()
    await clock.settle()
  }
  return { rec, clock, push, exit, ctl }
}

export const COMMAND = (command: string) => ({
  command, args: '', origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 },
})

export const SKILL = { skill: 'foreman', text: 'Foreman skill body.', frontmatter: {}, source: 'userSettings' }

export const COMPOSE = { model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop' as const], tools: [], outputStyle: null, traits: [] }

export const PANE_PROPS = (placement: 'dock' | 'widget') => ({
  title: 'Foreman', isFocused: false, bodyColumns: 60, placement, scroll: { offset: 0, bodyRows: 60 }, view: {},
})
