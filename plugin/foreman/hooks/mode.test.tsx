import { expect, mock, test } from 'claude-code/testing'

import { BATCH_RESULT, BOARD_LINE, COMMAND, COMPOSE, EVENTS_DONE, EVENTS_QUESTION, PANE_PROPS, SKILL, engine } from './fixtures'
import { WAIT_MODE } from './model'

const PANE = { plugin: 'foreman', component: 'Pane' as const, requestId: 'foreman' }
const EDIT = { tool: 'Edit', file_path: '/repo/src/daemon.ts', old_string: 'a', new_string: 'b' } as const

test('the pane: plan checklist, then builders grouped Asking / Building / To review / Merged', async ($, on) => {
  const { rec, push } = engine(on)
  on('tool.call', () => ({ result: {}, text: BATCH_RESULT }))
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  expect(rec.opened).toContain('foreman')
  await push(BOARD_LINE)
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface, props: PANE_PROPS('dock') })
    for (const text of ['Shared types', 'Daemon, client and CLI', 'End-to-end checks', 'Asking', 'Building', 'To review', 'Merged', 'Queued']) {
      expect(await ui.find({ type: 'Text', text })).toBeDefined()
    }
    expect(await ui.find({ type: 'Text', text: 'Waiting for your answer in the chat.' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Opus is reviewing' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /6 min · \$0\.06 · npm test/ })).toBeDefined()
    expect(await ui.find({ text: 'Plan 1 of 3 steps' })).toBeDefined() // the plan's Progress
    for (const key of ['stop-tdaemon01', 'note-tdaemon01', 'open-tdaemon01', 'stop-tcli00001']) {
      expect(await ui.find({ type: 'Button', key })).toBeDefined()
    }
    expect(await ui.find({ type: 'Button', key: 'stop-tsched001' })).toBeUndefined()
    // This run's merged task shows; the 4 merged tasks of earlier runs are one history line.
    expect(await ui.find({ type: 'Text', text: 'Shared types and stub modules' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Old task 1' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'and 4 earlier tasks' })).toBeDefined()
    await ui.unmount()
  }
})

test('pane buttons: Stop runs snapshot.js stop, Note opens a field that sends the note', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('dock') })
  await ui.press({ key: 'stop-tdaemon01' })
  expect(rec.runs.some(r => r.at(-2) === 'stop' && r.at(-1) === 'tdaemon01')).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'Stopped Daemon core and entry point.' })).toBeDefined()
  await ui.press({ key: 'note-tdaemon01' })
  await ui.input({ key: 'note-in-tdaemon01', text: 'Keep the old CLI flags' })
  expect(rec.runs.some(r => r.includes('note') && r.includes('Keep the old CLI flags'))).toBe(true)
  expect(await ui.find({ type: 'Input', key: 'note-in-tdaemon01' })).toBeUndefined()
  await ui.press({ key: 'open-tdaemon01' })
  expect(rec.runs.some(r => r[0] === 'open' && r[1] === 'http://127.0.0.1:4319/#/task/tdaemon01')).toBe(true)
  await ui.unmount()
})

test('the widget is a plan progress bar with counts; the phone gets the compact card', async ($, on) => {
  const { push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const w = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('widget') })
  expect(await w.find({ text: 'Ballast 1 of 3 steps' })).toBeDefined() // the Progress bar
  expect(await w.find({ type: 'Text', text: /^0\/5 merged$/ })).toBeDefined() // no card yet: unmerged work only
  expect(await w.find({ type: 'Text', text: 'Asking' })).toBeUndefined()
  await w.unmount()
  const m = await $.ui.mount({ ...PANE, surface: 'mobile', props: PANE_PROPS('dock') })
  expect(await m.find({ type: 'Text', text: /Ballast · 5 tasks · \$0\.13/ })).toBeDefined()
  expect(await m.find({ type: 'Button' })).toBeUndefined()
  await m.unmount()
})

test('events within 2 s go to Opus as one prompt.submit with wait: false', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE.slice(0, 30))
  await push(EVENTS_DONE.slice(30))
  await clock.advance(800)
  await push(EVENTS_QUESTION)
  expect(rec.submitted.length).toBe(0)
  await clock.advance(2000)
  expect(rec.submitted.length).toBe(1)
  const sent = rec.submitted[0]!
  expect(sent.text.startsWith('[foreman]')).toBe(true)
  expect(sent.text).toContain('return to what the user asked')
  expect(sent.text).toContain('DONE tsched001')
  expect(sent.text).toContain('QUESTION from tcli00001')
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(1)
})

test('a [foreman] message shows as event lines in the chat', async ($, on) => {
  engine(on)
  const ui = await $.ui.mount({
    plugin: 'foreman', component: 'UserMessage', requestId: 'm1', surface: 'desktop',
    props: { text: '[foreman] Builder events arrived.\n\nDONE tsched001 (Schedule math and persistence)\nSummary: x', origin: { kind: 'plugin', name: 'foreman' }, isExpanded: false },
  })
  expect(await ui.find({ type: 'Text', text: 'Schedule math and persistence is done. Opus is reviewing it.' })).toBeDefined()
  await ui.unmount()
})

test('the system prompt section is there only while foreman mode is on', async ($, on) => {
  const { rec } = engine(on)
  const before = await $.prompt.compose(COMPOSE as never)
  expect(before.sections.some(s => s.id === 'foreman:wait-mode')).toBe(false)
  const skill = await $.skill.prompt(SKILL as never)
  expect(skill.text).toContain('Foreman plugin is active')
  const after = await $.prompt.compose(COMPOSE as never)
  const section = after.sections.find(s => s.id === 'foreman:wait-mode')
  expect(section?.text.startsWith('Foreman plugin is active')).toBe(true)
  expect(section?.text).toBe(WAIT_MODE)
  expect(section?.scope).toBe('session')
  expect(rec.runs.some(r => r.includes('own') && r.includes('/repo') && r.includes('ses-1'))).toBe(true)
  expect(rec.watchers[0]).toContain('--consume')
})

test('an Edit by Opus places a warning only while foreman mode is on, and never blocks it', async ($, on) => {
  const { rec } = engine(on)
  on('tool.call', () => ({ result: {} }))
  const off = await $.tool.call(EDIT as never)
  expect(off.deny).toBeUndefined()
  expect(rec.placed.length).toBe(0)

  await $.skill.prompt(SKILL as never)
  const onCall = await $.tool.call(EDIT as never)
  expect(onCall.deny).toBeUndefined()
  const warn = rec.placed.find(id => id.startsWith('edit-'))!
  expect(warn).toBeDefined()
  const ui = await $.ui.mount({ plugin: 'foreman', component: 'Placed', requestId: 'w', surface: 'desktop', props: { id: warn, plugin: 'foreman' } })
  expect(await ui.find({ type: 'Text', text: 'Opus edited src/daemon.ts directly. In foreman mode, builders write the code.' })).toBeDefined()
  await ui.unmount()

  await $.tool.call({ ...EDIT, agentId: 'sub-1' } as never)
  expect(rec.placed.filter(id => id.startsWith('edit-')).length).toBe(1)
})

test('/foreman-off stops the watcher, disowns, closes the pane, clears the status, and stops wakes and warnings', async ($, on) => {
  const { rec, clock, push } = engine(on)
  on('tool.call', () => ({ result: {} }))
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE)
  const out = await $.command.run(COMMAND('foreman-off') as never)
  expect(out.text).toContain('off')
  expect(rec.ended).toBe(1)
  expect(rec.runs.some(r => r.includes('disown') && r.includes('ses-1'))).toBe(true)
  expect(rec.closed).toContain('foreman')
  expect(rec.status.at(-1)).toBeUndefined()
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(0)
  await $.tool.call(EDIT as never)
  expect(rec.placed.some(id => id.startsWith('edit-'))).toBe(false)
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(false)
})

test('Opus stopping while a product question waits notifies the user', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const before = rec.notified.length
  await $.turn.complete({ answer: 'Delegated.', durationMs: 1000, isAborted: false, turnId: 't1', usage: {} } as never)
  expect(rec.notified.length).toBe(before + 1)
  expect(rec.notified.at(-1)?.text).toContain('Opus stopped')
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'sub-1', usage: {} } as never)
  expect(rec.notified.length).toBe(before + 1)
})

test('a session that does not own the project gets a read-only status line, no wakes and no cards', async ($, on) => {
  const { rec, clock, push } = engine(on)
  mock.env(on, { HOME: '/Users/me' })
  on('vcs.detect', () => ({ vcs: 'git', root: '/repo', mainRoot: null, revision: null, branch: 'main', defaultBranch: 'main', remote: null }))
  on('fs.stat', () => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/repo' } }))
  on('fs.read', () => ({ value: JSON.stringify({ session: 'ses-other', at: '2026-12-09T11:59:30.000Z' }) }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(rec.watchers.length).toBe(1)
  expect(rec.watchers[0]).not.toContain('--consume')
  await push(BOARD_LINE)
  expect(rec.status.at(-1)).toContain('read-only')
  await push(EVENTS_DONE)
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(0)
  expect(rec.placed.length).toBe(0)
  expect(rec.opened.length).toBe(0)
})

test('a plan call turns foreman mode on; a delegate result tells Opus to end the turn', async ($, on) => {
  const { rec } = engine(on)
  on('tool.call', (_, e) => ({ result: {}, text: e.tool === 'mcp__foreman__delegate' ? 'tdaemon01  started  Daemon core and entry point\nCall wait_any to get questions and results.' : 'Plan set.' }))
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  expect(rec.runs.some(r => r.includes('own'))).toBe(true)
  expect(rec.watchers.length).toBe(1)
  expect(rec.placed.length).toBe(0)
  const ran = await $.tool.call({ tool: 'mcp__foreman__delegate', title: 'x', spec: 'y' } as never)
  expect(ran.context?.some(c => c.includes('Do not call wait_any'))).toBe(true)
  expect(rec.placed.filter(id => id.startsWith('b-')).length).toBe(1)
  expect(rec.watchers.length).toBe(1)
})

test('after a reload, an owner session claims again, re-attaches the watcher and sends waiting events', async ($, on) => {
  const { rec, clock } = engine(on)
  // What the code before the reload stored stays in $.state: answer it until the plugin writes its own.
  const seeded: Record<string, unknown> = {
    mode: { shape: 'mode-1', value: { role: 'owner', cwd: '/repo', session: 'ses-1', since: 1 } },
    pending: { shape: 'pending-1', value: ['DONE tsched001 (Schedule math and persistence)'] },
  }
  on('state.get', (_, e, next) => (e.key in seeded ? { value: { value: seeded[e.key], version: 1 } } : next(e)))
  on('state.set', (_, e, next) => {
    if (!(e.key in seeded)) return next(e)
    delete seeded[e.key]
    const { ifVersion: _v, ...rest } = e as typeof e & { ifVersion?: number }
    return next(rest as typeof e)
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(rec.runs.some(r => r.includes('own') && r.includes('ses-1'))).toBe(true)
  expect(rec.watchers[0]).toContain('--consume')
  expect(rec.submitted.at(-1)?.text).toContain('DONE tsched001')
})

test('with foreman off, a session start runs no process, opens no pane and sets no status', async ($, on) => {
  const { rec, clock } = engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  await clock.advance(60_000)
  expect(rec.runs.length).toBe(0)
  expect(rec.watchers.length).toBe(0)
  expect(rec.opened.length).toBe(0)
  expect(rec.status.length).toBe(0)
})
