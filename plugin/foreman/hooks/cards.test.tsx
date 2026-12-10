import { expect, test } from 'claude-code/testing'

import { BATCH_RESULT, BOARD, BOARD_LINE, FINISHED_LINE, SKILL, engine } from './fixtures'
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
  expect(rec.submitted.at(-1)?.text).toContain('[foreman] The user answered product question q1')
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
