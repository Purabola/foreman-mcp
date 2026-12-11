import { expect, test } from 'claude-code/testing'

import type { Task } from '../types'
import { BATCH_RESULT, BATCH_TASKS, BOARD, BOARD_LINE, FINISHED_LINE, SKILL, boardOf, engine, line } from './fixtures'
import { statusText } from './model'

const placedRow = (id: string) => ({ plugin: 'foreman', component: 'Placed' as const, requestId: `row-${id}`, props: { id, plugin: 'foreman' } })

test('a delegate_batch call places a card: rows and waves from the board', async ($, on) => {
  const { rec, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: BATCH_RESULT }))
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  await push(BOARD_LINE.slice(0, 50), BOARD_LINE.slice(50))

  const card = rec.placed.find(id => id.startsWith('b-'))
  expect(card).toBeDefined()
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...placedRow(card!), surface })
    expect(await ui.find({ type: 'Text', text: /6 tasks · 2 waves/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Wave 1 · after Interface and contract' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Wave 2 · after Daemon core and entry point' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'asking you' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'to review' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /npm test · 41 of 58 passing · 6 min · \$0\.06/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /merged 70385f4/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /asks: Should `ballast hold 101`/ })).toBeDefined()
    expect((await ui.findAll({ type: 'Text', text: '○' })).length).toBe(2)
    expect(await ui.find({ type: 'Button', key: 'open' })).toBeDefined()
    await ui.unmount()
  }
})

test('the card collapses to one summary line when the plan finishes', async ($, on) => {
  const { rec, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: BATCH_RESULT }))
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  await push(BOARD_LINE)
  await push(FINISHED_LINE)
  const card = rec.placed.find(id => id.startsWith('b-'))!
  const ui = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /· 6 tasks merged · builders \$0\.\d\d · \d+ min/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Wave 1/ })).toBeUndefined()
  await ui.unmount()
  expect(rec.notified.some(n => n.text.startsWith('Plan finished.'))).toBe(true)
})

test('on the phone the card is the compact card', async ($, on) => {
  const { rec, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: BATCH_RESULT }))
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  await push(BOARD_LINE)
  const card = rec.placed.find(id => id.startsWith('b-'))!
  const ui = await $.ui.mount({ ...placedRow(card), surface: 'mobile' })
  expect(await ui.find({ type: 'Text', text: /Ballast · 6 tasks · \$0\.15/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● 1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '○ 2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Wave/ })).toBeUndefined()
  await ui.unmount()
})

test('a product question gets an answer card; the answer goes to the builder and to Opus', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const card = rec.placed.find(id => id.startsWith('q-'))!
  expect(card).toBe('q-tcli00001-q1')
  expect(rec.notified.some(n => n.text.includes('Should `ballast hold 101`'))).toBe(true)
  await push(BOARD_LINE) // the same question again: no second card
  expect(rec.placed.filter(id => id.startsWith('q-')).length).toBe(1)

  const ui = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /SPEC.md §6/ })).toBeDefined()
  expect(await ui.find({ type: 'Input', key: 'answer' })).toBeDefined()
  await ui.press({ key: 'choice-1' })
  expect(rec.runs.some(r => r.includes('answer') && r.includes('tcli00001') && r.includes('q1') && r.includes('Clamp to 100'))).toBe(true)
  expect(rec.submitted.at(-1)?.text).toContain('[foreman] answer to tcli00001 q1 sent (details attached)')
  expect(rec.submitted.at(-1)?.text).not.toContain('Clamp to 100')
  // The full answer text rides as hidden context (driven through the hook: the
  // test engine does not run it for the plugin's own submits).
  await $.prompt.submit({ text: rec.submitted.at(-1)!.text, wait: false, origin: { kind: 'plugin', name: 'foreman' } } as never)
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('Details of the [foreman] message above:')
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('The user answered product question q1 from tcli00001')
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('"Clamp to 100"')
  expect(await ui.find({ type: 'Text', text: /Sent to the builder: Clamp to 100/ })).toBeDefined()
  await ui.unmount()
})

test('a typed answer goes out with Send to builder', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const ui = await $.ui.mount({ ...placedRow('q-tcli00001-q1'), surface: 'terminal' })
  await ui.input({ key: 'answer', text: 'Refuse, and say the range', kind: 'change' })
  await ui.press({ key: 'send' })
  expect(rec.runs.some(r => r.includes('Refuse, and say the range'))).toBe(true)
  await ui.unmount()
})

test('the status line counts this run only: old merged tasks are left out', async ($, on) => {
  const { rec, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: BATCH_RESULT }))
  // Before any card: only work that is not merged counts (the board also holds 4 merged tasks of earlier runs, $3.01).
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  expect(rec.status.at(-1)).toBe('1 asking · 1 building · 1 to review · 2 queued · $0.13')
  // With this session's batch: its merged task and its cost count; history still does not.
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  await push(BOARD_LINE)
  expect(rec.status.at(-1)).toBe('1 asking · 1 building · 1 to review · 1 merged · 2 queued · $0.15')
  expect(BOARD.totals.merged).toBe(5)
  expect(statusText(BOARD.totals, 'peer')).toContain('read-only')
  expect(statusText({ asking: 0, building: 3, review: 2, merged: 0, queued: 0, failed: 0, cost: 0.14 })).toBe('3 building · 2 to review · $0.14')
})

// ── review fixes ──

const NO_PLAN = (tasks: Task[]) => line({ ...boardOf(tasks), plan: null })

test('a scout delegate or a delegate for another repo places no card', async ($, on) => {
  const { rec } = engine(on)
  on('tool.call', () => ({ result: {}, text: 'tscout001  started  Map the auth flow\nCall wait_any.' }))
  await $.tool.call({ tool: 'mcp__foreman__delegate', title: 'x', spec: 'y', mode: 'scout' } as never)
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [{ key: 'a', title: 'x', spec: 'y', mode: 'scout' }] } as never)
  const other = await $.tool.call({ tool: 'mcp__foreman__delegate', title: 'x', spec: 'y', project: '/other/repo' } as never)
  expect(rec.placed.filter(id => id.startsWith('b-')).length).toBe(0)
  expect(other.context?.some(c => c.includes('Do not call wait_any'))).toBe(true)
  await $.tool.call({ tool: 'mcp__foreman__delegate', title: 'x', spec: 'y', project: '/repo/' } as never)
  expect(rec.placed.filter(id => id.startsWith('b-')).length).toBe(1)
})

test('a card whose tasks never come to the board draws one line after 20 s, not "starting" forever', async ($, on) => {
  const { rec, clock, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: 'tgone0001  started  Somewhere else\nCall wait_any.' }))
  await $.tool.call({ tool: 'mcp__foreman__delegate', title: 'x', spec: 'y' } as never)
  await push(BOARD_LINE)
  const card = rec.placed.find(id => id.startsWith('b-'))!
  const early = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await early.find({ type: 'Text', text: /Builders are starting/ })).toBeDefined()
  await early.unmount()
  await clock.advance(21_000)
  const late = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await late.find({ type: 'Text', text: /Builders are starting/ })).toBeUndefined()
  expect(await late.find({ type: 'Text', text: /Not a build task in this project/ })).toBeDefined()
  await late.unmount()
})

test('without a plan, the finish waits 30 s after the last delegate and running tasks hold it; a failed task gets no check', async ($, on) => {
  const { rec, clock, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: 'tdone0001  started  Done one\ntfail0001  started  Failed one' }))
  const done = BATCH_TASKS[2]!
  const a = { ...done, id: 'tdone0001', title: 'Done one' }
  const b = { ...done, id: 'tfail0001', title: 'Failed one' }
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  await push(NO_PLAN([a, b]))
  const finished = () => rec.notified.filter(n => n.text.includes('finished.')).length
  // One merged, one still in review: not finished.
  await push(NO_PLAN([{ ...a, ui: 'merged', state: 'merged' }, { ...b, ui: 'review', state: 'done' }]))
  await clock.advance(31_000)
  expect(finished()).toBe(0)
  // One merged, one failed: finished, but only after the quiet time.
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  await push(NO_PLAN([{ ...a, ui: 'merged', state: 'merged' }, { ...b, ui: 'failed', state: 'failed' }]))
  expect(finished()).toBe(0)
  await clock.advance(31_000)
  expect(finished()).toBe(1)
  await push(NO_PLAN([{ ...a, ui: 'merged', state: 'merged', minutes: 3 }, { ...b, ui: 'failed', state: 'failed' }]))
  expect(finished()).toBe(1)
  const card = rec.placed.find(id => id.startsWith('b-'))!
  const ui = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '✕' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '✓' })).toBeUndefined()
  await ui.unmount()
})

test('with a plan, every step done is not finished while a task still runs', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(line(boardOf([...BATCH_TASKS], ['done', 'done'])))
  expect(rec.notified.some(n => n.text.startsWith('Plan finished.'))).toBe(false)
  await push(FINISHED_LINE)
  expect(rec.notified.some(n => n.text.startsWith('Plan finished.'))).toBe(true)
})

test('a closed question card opens again when its question returns; closing and answering cancel both notices', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const asked = () => rec.notified.filter(n => n.text.includes('Should `ballast hold 101`')).length
  expect(asked()).toBe(1)
  const card = 'q-tcli00001-q1'
  const quiet = BATCH_TASKS.map(t => (t.id === 'tcli00001' ? { ...t, ui: 'building' as const, openQuestion: null } : t))
  await push(line(boardOf(quiet)))
  expect(rec.cancelled).toContain(card)
  expect(rec.cancelled).toContain(`stopped-${card}`)
  const closed = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await closed.find({ type: 'Text', text: /^Closed:/ })).toBeDefined()
  await closed.unmount()
  await push(BOARD_LINE)
  expect(asked()).toBe(2)
  const open = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await open.find({ type: 'Button', key: 'choice-1' })).toBeDefined()
  rec.cancelled.length = 0
  await open.press({ key: 'choice-1' })
  expect(rec.cancelled).toContain(card)
  expect(rec.cancelled).toContain(`stopped-${card}`)
  await open.unmount()
})

test('a second press while the answer is sending does nothing', async ($, on) => {
  const { rec, push, ctl } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  let release: () => void = () => undefined
  const held = new Promise<void>(r => { release = r })
  ctl.snap = async argv => { if (argv.includes('answer')) await held; return { ok: true } }
  const ui = await $.ui.mount({ ...placedRow('q-tcli00001-q1'), surface: 'desktop' })
  const first = ui.press({ key: 'choice-1' })
  const second = ui.press({ key: 'choice-0' })
  // The hooks environment has setTimeout at run time; its typings leave it out.
  const later = (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => unknown }).setTimeout
  await new Promise<void>(r => { later(r, 20) })
  release()
  await Promise.all([first, second])
  expect(rec.runs.filter(r => r.includes('answer')).length).toBe(1)
  expect(await ui.find({ type: 'Text', text: /Sent to the builder: Clamp to 100/ })).toBeDefined()
  await ui.unmount()
})

test('a typed answer is kept in session state, so a reload does not lose it', async ($, on) => {
  const { push } = engine(on)
  const kept: unknown[] = []
  on('state.set', (_, e, next) => { if (e.key === 'drafts') kept.push(e.value); return next(e) })
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const ui = await $.ui.mount({ ...placedRow('q-tcli00001-q1'), surface: 'terminal' })
  await ui.input({ key: 'answer', text: 'Refuse, and say the range', kind: 'change' })
  expect(JSON.stringify(kept)).toContain('Refuse, and say the range')
  await ui.unmount()
})

// ── a product question with no choices, on the phone ──

const OPEN_QUESTION = (myDefault: string) => line(boardOf(BATCH_TASKS.map(t => (t.id === 'tcli00001' && t.openQuestion
  ? { ...t, openQuestion: { ...t.openQuestion, options: [], my_default: myDefault } }
  : t))))
const DEFAULT_LABEL = "Use the builder's default (Refuse with E_BAD_ARGS)"

test('on the phone, a question with no choices offers the builder\'s default, which goes out as the answer', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(OPEN_QUESTION('Refuse with E_BAD_ARGS'))
  const card = 'q-tcli00001-q1'
  const phone = await $.ui.mount({ ...placedRow(card), surface: 'mobile' })
  expect(await phone.find({ type: 'Button', key: 'default', text: DEFAULT_LABEL })).toBeDefined()
  expect(await phone.find({ type: 'Text', text: 'Or reply in the chat and Opus passes it on.' })).toBeDefined()
  expect(await phone.find({ type: 'Input' })).toBeUndefined()
  // The desktop card is as before: a text field, no default button.
  const desk = await $.ui.mount({ ...placedRow(card), surface: 'desktop' })
  expect(await desk.find({ type: 'Input', key: 'answer' })).toBeDefined()
  expect(await desk.find({ type: 'Button', key: 'default' })).toBeUndefined()
  await desk.unmount()
  await phone.press({ key: 'default' })
  expect(rec.runs.some(r => r.at(-4) === 'answer' && r.at(-3) === 'tcli00001' && r.at(-2) === 'q1' && r.at(-1) === 'Refuse with E_BAD_ARGS')).toBe(true)
  expect(rec.submitted.at(-1)?.text).toContain('[foreman] answer to tcli00001 q1 sent (details attached)')
  expect(rec.submitted.at(-1)?.text).not.toContain('Refuse with E_BAD_ARGS')
  await $.prompt.submit({ text: rec.submitted.at(-1)!.text, wait: false, origin: { kind: 'plugin', name: 'foreman' } } as never)
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('"Refuse with E_BAD_ARGS"')
  expect(await phone.find({ type: 'Text', text: /Sent to the builder: Refuse with E_BAD_ARGS/ })).toBeDefined()
  await phone.unmount()
})

test('on the phone, a question with no choices and no default shows only the chat line', async ($, on) => {
  const { push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(OPEN_QUESTION(''))
  const phone = await $.ui.mount({ ...placedRow('q-tcli00001-q1'), surface: 'mobile' })
  expect(await phone.find({ type: 'Button' })).toBeUndefined()
  expect(await phone.find({ type: 'Text', text: 'Or reply in the chat and Opus passes it on.' })).toBeDefined()
  await phone.unmount()
})

test('on the phone, a question with choices keeps its choice buttons and no default button', async ($, on) => {
  const { push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const phone = await $.ui.mount({ ...placedRow('q-tcli00001-q1'), surface: 'mobile' })
  expect(await phone.find({ type: 'Button', key: 'choice-1' })).toBeDefined()
  expect(await phone.find({ type: 'Button', key: 'default' })).toBeUndefined()
  expect(await phone.find({ type: 'Text', text: 'Or type your answer in the chat.' })).toBeDefined()
  await phone.unmount()
})
