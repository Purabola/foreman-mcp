import { expect, mock, test } from 'claude-code/testing'

import type { On } from 'claude-code'

import {
  BATCH_RESULT, BOARD, BOARD_LINE, COMMAND, COMPOSE, EVENTS_DONE, EVENTS_QUESTION, PANE_PROPS, SKILL, engine, line,
} from './fixtures'
import { WAIT_MODE, eventsSubset } from './model'

const PANE = { plugin: 'foreman', component: 'Pane' as const, requestId: 'foreman' }
const EDIT = { tool: 'Edit', file_path: '/repo/src/daemon.ts', old_string: 'a', new_string: 'b' } as const
const TURN = (turnId: string) => ({ answer: '', durationMs: 1, isAborted: false, turnId, usage: {} }) as never
const END = (reason: string) => ({ reason, sessionId: 'ses-1', resume: { id: 'ses-1' } }) as never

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

test('events within 3 s go to Opus as one short prompt.submit with wait: false', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE.slice(0, 30))
  await push(EVENTS_DONE.slice(30))
  await clock.advance(2500)
  await push(EVENTS_QUESTION)
  expect(rec.submitted.length).toBe(0)
  await clock.advance(1000)
  expect(rec.submitted.length).toBe(1)
  const sent = rec.submitted[0]!
  expect(sent.text.startsWith('[foreman] DONE tsched001 (Schedule math and persistence)')).toBe(true)
  expect(sent.text).toContain('QUESTION tcli00001 q1')
  expect(sent.text).not.toContain('return to what the user asked')
  expect(sent.text).not.toContain('Summary:')
  expect(sent.text).not.toContain('Should `ballast hold 101`')
  expect(sent.origin).toEqual({ kind: 'plugin', name: 'foreman' })
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(1)
})

test('the prompt.submit hook attaches the full wake text as hidden context for this plugin only', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE)
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(1)
  const text = rec.submitted[0]!.text
  expect(text).toMatch(/#w\d+$/)
  // The test engine does not run the plugin's hook for the plugin's own submits,
  // so drive the hook the way the real engine does, with a plugin-origin submit.
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } } as never)
  expect(rec.submitted.at(-1)?.context).toBeUndefined()
  await $.prompt.submit({ text, wait: false, origin: { kind: 'plugin', name: 'other' } } as never)
  expect(rec.submitted.at(-1)?.context).toBeUndefined()
  await $.prompt.submit({ text, wait: false, origin: { kind: 'plugin', name: 'foreman' } } as never)
  const full = rec.submitted.at(-1)?.context?.join('\n') ?? ''
  expect(full).toContain('Details of the [foreman] message above:')
  expect(full).toContain('return to what the user asked')
  expect(full).toContain('DONE tsched001')
  expect(full).toContain('schedule math done')
  // Consumed: a second submit of the same line gets no context again.
  await $.prompt.submit({ text, wait: false, origin: { kind: 'plugin', name: 'foreman' } } as never)
  expect(rec.submitted.at(-1)?.context).toBeUndefined()
})

test('the short line clips long titles and shows at most 6 events, then +N more', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const longTitle = 'A very long builder title that keeps going and going past fifty characters surely'
  const events = Array.from({ length: 8 }, (_, i) => ({
    e: { id: `e${i}`, task: `t000000${i}`, kind: 'done' },
    text: `DONE t000000${i} (${i === 0 ? longTitle : `Task ${i}`})\nSummary: secret summary ${i}`,
  }))
  await push(line({ type: 'events', events: events.map(x => x.e), text: events.map(x => x.text).join('\n\n---\n\n') }))
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(1)
  const text = rec.submitted[0]!.text
  expect(text).not.toContain(longTitle)
  expect(text).not.toContain('secret summary')
  expect(text).toContain('+2 more')
  const title = text.match(/\((.*?)\)/)?.[1] ?? ''
  expect(title.length).toBe(50)
  expect(title.endsWith('…')).toBe(true)
  // 6 shown items + "+2 more", with the #wN token on the last segment.
  expect(text.slice('[foreman] '.length).split(' · ').length).toBe(7)
  expect(text).toMatch(/#w\d+$/)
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
  // Opus learns that wake mode ended, and gets the events that never woke it (a command may not submit).
  expect(out.context?.some(c => c.includes('wake mode ended') && c.includes('wait_any'))).toBe(true)
  expect(out.context?.some(c => c.includes('DONE tsched001'))).toBe(true)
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

test('Opus stopping while a product question waits notifies the user once, not right after the card notice', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  const before = rec.notified.length
  await $.turn.complete(TURN('t0'))
  expect(rec.notified.length).toBe(before) // the card's own notice is younger than 60 s
  await clock.advance(60_000)
  await $.turn.complete(TURN('t1'))
  expect(rec.notified.length).toBe(before + 1)
  expect(rec.notified.at(-1)?.text).toContain('Opus stopped')
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'sub-1', usage: {} } as never)
  expect(rec.notified.length).toBe(before + 1)
  await clock.advance(60_000)
  await $.turn.complete(TURN('t3'))
  expect(rec.notified.length).toBe(before + 1) // once per question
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
    pending: { shape: 'pending-2', value: [{ text: 'DONE tsched001 (Schedule math and persistence)', ids: ['e1'] }] },
  }
  // Version 0 is where the real (empty) store stands, so the plugin's first write lands once.
  on('state.get', (_, e, next) => (e.key in seeded ? { value: { value: seeded[e.key], version: 0 } } : next(e)))
  on('state.set', (_, e, next) => {
    delete seeded[e.key]
    return next(e)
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

// ── review fixes ──

test('a refused wake keeps its events on show and tries again after 5 s and 15 s', async ($, on) => {
  const { rec, clock, push, ctl } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  let tries = 0
  ctl.submit = () => { tries += 1; return { drop: 'a Stop hook blocked it' } }
  await push(EVENTS_DONE)
  await clock.advance(3000)
  expect(tries).toBe(1)
  expect(rec.submitted.length).toBe(0)
  await push(line({ ...BOARD, projectName: 'Ballast 2' })) // a new board does not hide the error while the events wait
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('dock') })
  expect(await ui.find({ type: 'Text', text: /Could not wake Opus: a Stop hook blocked it/ })).toBeDefined()
  await ui.unmount()
  await clock.advance(5000)
  expect(tries).toBe(2)
  await clock.advance(14_000)
  expect(tries).toBe(2) // the second wait is 15 s
  ctl.submit = text => ({ text })
  await clock.advance(1000)
  expect(rec.submitted.length).toBe(1)
  expect(rec.submitted[0]?.text).toContain('DONE tsched001')
  // The retry stored the hidden text again: the hook still attaches it.
  await $.prompt.submit({ text: rec.submitted[0]!.text, wait: false, origin: { kind: 'plugin', name: 'foreman' } } as never)
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('schedule math done')
  const after = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('dock') })
  expect(await after.find({ type: 'Text', text: /Could not wake Opus/ })).toBeUndefined()
  await after.unmount()
})

test('a turn end sends events that still wait, without waiting for the retry', async ($, on) => {
  const { rec, clock, push, ctl } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  ctl.submit = () => ({ drop: 'busy' })
  await push(EVENTS_DONE)
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(0)
  ctl.submit = text => ({ text })
  await $.turn.complete(TURN('t1'))
  await clock.settle()
  expect(rec.submitted.length).toBe(1)
  await clock.advance(60_000)
  expect(rec.submitted.length).toBe(1)
})

test('after /clear the owner claims again under the new session id and restarts its watcher', async ($, on) => {
  const { rec, clock, push, ctl } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  expect(rec.watchers.length).toBe(1)
  await $.session.end(END('clear'))
  ctl.sessionId = 'ses-2'
  await clock.advance(1000)
  // The MCP server keeps ses-1 (its environment is fixed at spawn): the claim and the
  // watcher cover both ids, so wakes stay immediate and the server agrees with the plugin.
  const own = rec.runs.find(r => r.includes('own') && r.includes('ses-2'))
  expect(own?.slice(-2)).toEqual(['ses-2', 'ses-1'])
  expect(rec.watchers.length).toBe(2)
  expect(rec.watchers[1]).toContain('ses-2')
  expect(rec.watchers[1]?.join(' ')).toContain('--alias ses-1')
  expect(rec.watchers[1]).toContain('--consume')
  expect(rec.ended).toBe(1)
})

test('a /clear while foreman is off is remembered: a later /foreman claims the old id too', async ($, on) => {
  const { rec, ctl } = engine(on)
  await $.session.end(END('clear'))
  ctl.sessionId = 'ses-2'
  await $.skill.prompt(SKILL as never)
  const own = rec.runs.find(r => r.includes('own'))
  expect(own?.slice(-2)).toEqual(['ses-2', 'ses-1'])
  expect(rec.watchers[0]?.join(' ')).toContain('--session ses-2 --alias ses-1')
})

test('any other session end drops the claim and stops the watcher', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await $.session.end(END('prompt_input_exit'))
  expect(rec.runs.some(r => r.includes('disown') && r.includes('ses-1'))).toBe(true)
  expect(rec.ended).toBe(1)
})

test('an owner whose project another session took goes read-only, says so, and still gets wakes for its own tasks', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(line({ ...BOARD, owner: { session: 'ses-other', at: '2026-12-09T11:59:50.000Z' } }))
  expect(rec.status.some(t => t?.includes('another session took foreman'))).toBe(true)
  expect(rec.toasts.some(t => t.includes('another session took foreman'))).toBe(true)
  expect(rec.watchers.length).toBe(2)
  // Its watcher consumes; as a non-owner, watch.js gives it only its own session's events.
  expect(rec.watchers[1]).toContain('--consume')
  expect(rec.watchers[1]).toContain('ses-1')
  await push(EVENTS_DONE)
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(1)
  expect(rec.submitted[0]?.text).toContain('DONE tsched001')
  // The wait-mode section stays only for the owner.
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(false)
})

test('a displaced owner takes the project back when the other session leaves, and tells the user', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(line({ ...BOARD, owner: { session: 'ses-other', at: '2026-12-09T11:59:50.000Z' } }))
  expect(rec.watchers.length).toBe(2)
  const claims = () => rec.runs.filter(r => r.includes('own') && r.includes('ses-1')).length
  const before = claims()
  // The other session ran /foreman-off: the owner file is gone.
  await push(line({ ...BOARD, owner: null }))
  expect(claims()).toBe(before + 1)
  expect(rec.toasts.some(t => t.includes('runs foreman in this project again'))).toBe(true)
  expect(rec.watchers.length).toBe(3)
  expect(rec.watchers[2]).toContain('--consume')
  expect(rec.status.at(-1)).not.toContain('read-only')
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(true)
  await clock.advance(1000)
})

test('a displaced owner that cannot take the project back tells Opus that wakes ended', async ($, on) => {
  const { rec, push, ctl } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(line({ ...BOARD, owner: { session: 'ses-other', at: '2026-12-09T11:59:50.000Z' } }))
  ctl.snap = argv => (argv.includes('own') ? { ok: false, error: 'not a git repository' } : { ok: true, msg: 'ok' })
  await push(line({ ...BOARD, owner: { session: 'ses-other', at: '2026-12-09T11:50:00.000Z' } }))
  expect(rec.submitted.some(s => s.text.includes('wake mode ended'))).toBe(true)
  expect(rec.submitted.find(s => s.text.includes('wake mode ended'))?.text).toContain('(details attached)')
  const ended = rec.submitted.find(s => s.text.includes('wake mode ended'))!
  await $.prompt.submit({ text: ended.text, wait: false, origin: { kind: 'plugin', name: 'foreman' } } as never)
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('wake mode ended')
  expect(rec.submitted.at(-1)?.context?.join('\n')).toContain('wait_any')
  expect(rec.status.at(-1)).toBeUndefined()
})

test('an owner claims again when the owner file is gone or stale', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  const claims = () => rec.runs.filter(r => r.includes('own')).length
  expect(claims()).toBe(1)
  await clock.advance(31_000)
  await push(line({ ...BOARD, owner: null }))
  expect(claims()).toBe(2)
  await clock.advance(31_000)
  await push(line({ ...BOARD, owner: { session: 'ses-other', at: '2026-12-09T11:50:00.000Z' } }))
  expect(claims()).toBe(3)
  expect(rec.watchers.length).toBe(1) // still the owner's watcher
})

test('a watcher that keeps failing starts again at most 3 times: error lines do not reset the count', async ($, on) => {
  const { rec, clock, push, exit } = engine(on)
  await $.skill.prompt(SKILL as never)
  for (let i = 0; i < 5; i++) {
    await push(line({ type: 'error', message: 'board failed' }))
    await push(BOARD_LINE) // a board right after the start does not show a healthy watcher
    await exit()
    await clock.advance(5000)
  }
  expect(rec.watchers.length).toBe(4)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('dock') })
  expect(await ui.find({ type: 'Text', text: /The foreman watcher stopped/ })).toBeDefined()
  await ui.unmount()
})

test('a plan or delegate call from a subagent leaves this session alone', async ($, on) => {
  const { rec } = engine(on)
  on('tool.call', () => ({ result: {}, text: BATCH_RESULT }))
  const ran = await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [], agentId: 'sub-1' } as never)
  expect(ran.context?.some(c => c.includes('Do not call wait_any')) ?? false).toBe(false)
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [], agentId: 'sub-1' } as never)
  // The only process: marking the subagent's tasks, so the watcher leaves their events to it.
  expect(rec.runs.length).toBe(1)
  const at = rec.runs[0]?.indexOf('subagent') ?? -1
  expect(at).toBeGreaterThan(0)
  expect(rec.runs[0]?.[at + 1]).toBe('sub-1')
  expect(rec.runs[0]).toContain('tdaemon01')
  expect(rec.watchers.length).toBe(0)
  expect(rec.placed.length).toBe(0)
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(false)
})

test('a subagent that ends hands its tasks back to the main session\'s wakes', async ($, on) => {
  const { rec, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await $.turn.complete({ ...(TURN('t-sub') as object), agentId: 'sub-1' } as never)
  expect(rec.runs.some(r => r.includes('subagent-done') && r.includes('sub-1'))).toBe(true)
})

test('a peer stops watching and clears its status once the owner is gone', async ($, on) => {
  const { rec, clock, push } = engine(on)
  mock.env(on, { HOME: '/Users/me' })
  on('vcs.detect', () => ({ vcs: 'git', root: '/repo', mainRoot: null, revision: null, branch: 'main', defaultBranch: 'main', remote: null }))
  on('fs.stat', () => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/repo' } }))
  on('fs.read', () => ({ value: JSON.stringify({ session: 'ses-other', at: '2026-12-09T11:59:30.000Z' }) }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  await push(BOARD_LINE)
  expect(rec.status.at(-1)).toContain('read-only')
  await push(line({ ...BOARD, owner: null }))
  expect(rec.ended).toBe(1)
  expect(rec.status.at(-1)).toBeUndefined()
})

test('after a reload, a peer whose owner is gone clears its status line', async ($, on) => {
  const { rec, clock } = engine(on)
  const seeded: Record<string, unknown> = { mode: { shape: 'mode-1', value: { role: 'peer', cwd: '/repo', session: 'ses-1', since: 1 } } }
  on('state.get', (_, e, next) => (e.key in seeded ? { value: { value: seeded[e.key], version: 0 } } : next(e)))
  on('state.set', (_, e, next) => { delete seeded[e.key]; return next(e) })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(rec.status.length).toBe(1)
  expect(rec.status.at(-1)).toBeUndefined()
  expect(rec.watchers.length).toBe(0)
})

test('/foreman-off clears the error and the last action line', async ($, on) => {
  const { push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(line({ type: 'error', message: 'heartbeat failed: disk full' }))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('dock') })
  await ui.press({ key: 'stop-tdaemon01' })
  expect(await ui.find({ type: 'Text', text: /heartbeat failed/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Stopped Daemon core/ })).toBeDefined()
  await ui.unmount()
  await $.command.run(COMMAND('foreman-off') as never)
  const off = await $.ui.mount({ ...PANE, surface: 'desktop', props: PANE_PROPS('dock') })
  expect(await off.find({ type: 'Text', text: /heartbeat failed/ })).toBeUndefined()
  expect(await off.find({ type: 'Text', text: /Stopped Daemon core/ })).toBeUndefined()
  await off.unmount()
})

test('a failed claim is not tried or toasted again for 10 s', async ($, on) => {
  const { rec, clock, ctl } = engine(on)
  ctl.snap = argv => (argv.includes('own') ? { ok: false, error: 'not a git repo' } : { ok: true })
  on('tool.call', () => ({ result: {}, text: 'Plan set.' }))
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  expect(rec.runs.filter(r => r.includes('own')).length).toBe(1)
  expect(rec.toasts.length).toBe(1)
  await clock.advance(11_000)
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  expect(rec.runs.filter(r => r.includes('own')).length).toBe(2)
  expect(rec.toasts.length).toBe(2)
})

test('a not-a-repo claim failure tells Opus to set the repo up; the next plan retries at once and clears it', async ($, on) => {
  const { rec, ctl } = engine(on)
  const SETUP = '/repo is not a git repository, and foreman needs one (builders work in git worktrees). Set it up now, then call this tool again: run `git init` in /repo; add a .gitignore for this project (dependencies, build output, caches, .env and other secrets, .foreman/); `git add -A` and `git commit -m "Initial commit"`. Check `git status` first: do not commit secrets or large binaries. Tell the user in one line that you created the repository.'
  let claims = 0
  ctl.snap = argv => {
    if (!argv.includes('own')) return { ok: true }
    claims += 1
    return claims < 3 ? { ok: false, error: SETUP } : { ok: true }
  }
  on('tool.call', () => ({ result: {}, text: 'Plan set.' }))
  const plan = () => $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  await plan()
  expect(rec.toasts.some(t => t.includes('could not claim this project'))).toBe(true)
  let compose = await $.prompt.compose(COMPOSE as never)
  const section = compose.sections.find(s => s.id === 'foreman:repo-setup')
  expect(section?.text).toBe(SETUP)
  expect(section?.text).toContain('git init')
  // Still no repo, no clock advance: a repo-setup failure does not throttle the retry,
  // and the section is still one, not a pile.
  await plan()
  expect(claims).toBe(2)
  compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.filter(s => s.id === 'foreman:repo-setup').length).toBe(1)
  // Claude set the repo up and calls plan again: claim at once, section gone.
  await plan()
  expect(claims).toBe(3)
  expect(rec.watchers.length).toBe(1)
  compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:repo-setup')).toBe(false)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(true)
})

test('a no-commits claim failure also tells Opus, in the repo-setup section', async ($, on) => {
  const { ctl } = engine(on)
  const SETUP = 'The repository at /repo has no commits yet, and foreman needs one. Set it up now: add a .gitignore; `git add -A` and `git commit -m "Initial commit"`.'
  ctl.snap = argv => (argv.includes('own') ? { ok: false, error: SETUP } : { ok: true })
  on('tool.call', () => ({ result: {}, text: 'Plan set.' }))
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.find(s => s.id === 'foreman:repo-setup')?.text).toBe(SETUP)
})

test('another claim error (owner busy) stays toast-only and throttled', async ($, on) => {
  const { rec, clock, ctl } = engine(on)
  ctl.snap = argv => (argv.includes('own') ? { ok: false, error: 'owner busy' } : { ok: true })
  on('tool.call', () => ({ result: {}, text: 'Plan set.' }))
  const plan = () => $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  await plan()
  await plan()
  expect(rec.runs.filter(r => r.includes('own')).length).toBe(1)
  expect(rec.toasts.length).toBe(1)
  expect(rec.submitted.length).toBe(0)
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:repo-setup')).toBe(false)
  await clock.advance(11_000)
  await plan()
  expect(rec.runs.filter(r => r.includes('own')).length).toBe(2)
  expect(rec.toasts.length).toBe(2)
})

test('no edit warning for a failed edit or a file outside the project', async ($, on) => {
  const { rec } = engine(on)
  on('tool.call', (_, e) => ((e as unknown as { file_path?: string }).file_path === '/repo/src/bad.ts' ? { result: {}, isError: true, text: 'no match' } : { result: {} }))
  await $.skill.prompt(SKILL as never)
  await $.tool.call({ ...EDIT, file_path: '/repo/src/bad.ts' } as never)
  await $.tool.call({ ...EDIT, file_path: '/Users/me/notes/todo.md' } as never)
  expect(rec.placed.filter(id => id.startsWith('edit-')).length).toBe(0)
  await $.tool.call(EDIT as never)
  expect(rec.placed.filter(id => id.startsWith('edit-')).length).toBe(1)
})

test('event lines: a user action has a phrase, and a title may hold brackets', async ($, on) => {
  engine(on)
  const text = '[foreman] Builder events arrived.\n\nUSER ACTION on tcli00001 (Fix (wide) layout): stopped it\nDONE tsched001 (Schedule (v2) math)\nSummary: x'
  const ui = await $.ui.mount({
    plugin: 'foreman', component: 'UserMessage', requestId: 'm2', surface: 'desktop',
    props: { text, origin: { kind: 'plugin', name: 'foreman' }, isExpanded: false },
  })
  expect(await ui.find({ type: 'Text', text: 'Fix (wide) layout you acted on it.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Schedule (v2) math is done. Opus is reviewing it.' })).toBeDefined()
  await ui.unmount()
})

// ── asking before foreman turns on again ──

const DELEGATE = { tool: 'mcp__foreman__delegate', title: 'x', spec: 'y' } as const
const DELEGATE_TEXT = 'tdaemon01  started  Daemon core and entry point\nCall wait_any to get questions and results.'

/**
 * The engine's tools: a delegate answers DELEGATE_TEXT; the AskUserQuestion dialog that
 * $.ui.ask opens answers what `reply` gives (null: dismissed). Returns the dialogs asked.
 */
function tools(on: On, reply: () => string | null | Promise<string | null>) {
  const asked: { question: string; options: string[] }[] = []
  on('tool.call', async (_, e) => {
    if (e.tool !== 'AskUserQuestion') return { result: {}, text: DELEGATE_TEXT }
    const q = (e as unknown as { questions: { question: string; options: { label: string }[] }[] }).questions[0]!
    asked.push({ question: q.question, options: q.options.map(o => o.label) })
    const a = await reply()
    return (a === null ? { deny: 'dismissed' } : { result: { questions: [], answers: { [q.question]: a } } }) as never
  })
  return asked
}

test('after /foreman-off, a delegate asks once; Turn on turns foreman on again and the call goes on', async ($, on) => {
  const { rec } = engine(on)
  const asked = tools(on, () => 'Turn on')
  await $.skill.prompt(SKILL as never)
  await $.command.run(COMMAND('foreman-off') as never)
  expect(rec.watchers.length).toBe(1)
  const ran = await $.tool.call(DELEGATE as never)
  expect(asked).toEqual([{ question: 'Turn foreman back on for this session?', options: ['Turn on', 'Keep off'] }])
  expect(ran.deny).toBeUndefined()
  expect(ran.context?.some(c => c.includes('Do not call wait_any'))).toBe(true)
  expect(rec.watchers.length).toBe(2)
  expect(rec.placed.filter(id => id.startsWith('b-')).length).toBe(1)
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(true)
  // On again: no more questions.
  await $.tool.call(DELEGATE as never)
  expect(asked.length).toBe(1)
  // A fresh /foreman-off asks again.
  await $.command.run(COMMAND('foreman-off') as never)
  await $.tool.call({ tool: 'mcp__foreman__plan', goal: 'x', steps: [] } as never)
  expect(asked.length).toBe(2)
})

test('Keep off leaves foreman off for the call, does not ask on the next delegate, and asks again after a fresh /foreman-off', async ($, on) => {
  const { rec } = engine(on)
  const asked = tools(on, () => 'Keep off')
  await $.skill.prompt(SKILL as never)
  await $.command.run(COMMAND('foreman-off') as never)
  const ran = await $.tool.call(DELEGATE as never)
  expect(asked.length).toBe(1)
  expect(ran.deny).toBeUndefined()
  expect(ran.text).toBe(DELEGATE_TEXT)
  expect(ran.context?.some(c => c.includes('Do not call wait_any')) ?? false).toBe(false)
  expect(rec.watchers.length).toBe(1)
  expect(rec.runs.filter(r => r.includes('own')).length).toBe(1)
  expect(rec.placed.length).toBe(0)
  await $.tool.call(DELEGATE as never)
  await $.tool.call({ tool: 'mcp__foreman__delegate_batch', tasks: [] } as never)
  expect(asked.length).toBe(1)
  expect(rec.watchers.length).toBe(1)
  await $.command.run(COMMAND('foreman-off') as never)
  await $.tool.call(DELEGATE as never)
  expect(asked.length).toBe(2)
  // /foreman turns it on without a question and ends the off period.
  await $.skill.prompt(SKILL as never)
  expect(rec.watchers.length).toBe(2)
})

test('a fresh session\'s first delegate does not ask, nor one after a /foreman-off while foreman was never on', async ($, on) => {
  const { rec } = engine(on)
  const asked = tools(on, () => 'Keep off')
  await $.command.run(COMMAND('foreman-off') as never)
  const ran = await $.tool.call(DELEGATE as never)
  expect(asked.length).toBe(0)
  expect(ran.context?.some(c => c.includes('Do not call wait_any'))).toBe(true)
  expect(rec.watchers.length).toBe(1)
})

test('with no answer in 60 s the call goes on with foreman off; the late answer still counts', async ($, on) => {
  const { rec, clock } = engine(on)
  let answer: (a: string | null) => void = () => undefined
  const asked = tools(on, () => new Promise<string | null>(r => { answer = r }))
  await $.skill.prompt(SKILL as never)
  await $.command.run(COMMAND('foreman-off') as never)
  const first = $.tool.call(DELEGATE as never)
  await clock.settle()
  // A call made while the dialog is up waits for the same answer: no second dialog.
  const second = $.tool.call(DELEGATE as never)
  await clock.settle()
  expect(asked.length).toBe(1)
  await clock.advance(60_000)
  const [a, b] = await Promise.all([first, second])
  expect(a.deny).toBeUndefined()
  expect(a.text).toBe(DELEGATE_TEXT)
  expect(b.deny).toBeUndefined()
  expect(rec.watchers.length).toBe(1)
  expect(rec.toasts.some(t => t.includes('no answer'))).toBe(true)
  // The dialog is still up: the next call does not open another one, and does not wait.
  await $.tool.call(DELEGATE as never)
  expect(asked.length).toBe(1)
  answer('Turn on')
  await clock.settle()
  expect(rec.watchers.length).toBe(2)
  const compose = await $.prompt.compose(COMPOSE as never)
  expect(compose.sections.some(s => s.id === 'foreman:wait-mode')).toBe(true)
})

test('a dismissed question keeps foreman off for the call and asks again next time', async ($, on) => {
  const { rec } = engine(on)
  const asked = tools(on, () => null)
  await $.skill.prompt(SKILL as never)
  await $.command.run(COMMAND('foreman-off') as never)
  const ran = await $.tool.call(DELEGATE as never)
  expect(ran.deny).toBeUndefined()
  expect(rec.watchers.length).toBe(1)
  await $.tool.call(DELEGATE as never)
  expect(asked.length).toBe(2)
})

// ── replay ──

const NOW = Date.parse('2026-12-09T12:00:00.000Z')
const DONE_TEXT = 'DONE tsched001 (Schedule math and persistence)\nSummary: schedule math done'
const QUESTION_TEXT = 'QUESTION from tcli00001 (Client server, device client, CLI) — question_id q1\nShould `ballast hold 101` clamp to 100?'
const REPLAY = (ids: string[]) => {
  const all = [
    { e: { id: 'e1', task: 'tsched001', kind: 'done' }, text: DONE_TEXT },
    { e: { id: 'e2', task: 'tcli00001', kind: 'question', qid: 'q1' }, text: QUESTION_TEXT },
  ].filter(x => ids.includes(x.e.id))
  return line({ type: 'replay', events: all.map(x => x.e), text: all.map(x => x.text).join('\n\n---\n\n') })
}

/** An owner session after a reload, with what the code before it stored in $.state. */
function reloaded(on: On, stored: Record<string, unknown>) {
  const seeded: Record<string, unknown> = {
    mode: { shape: 'mode-1', value: { role: 'owner', cwd: '/repo', session: 'ses-1', since: 1 } },
    ...stored,
  }
  const writes: Record<string, unknown[]> = {}
  on('state.get', (_, e, next) => (e.key in seeded ? { value: { value: seeded[e.key], version: 0 } } : next(e)))
  on('state.set', (_, e, next) => {
    delete seeded[e.key]
    ;(writes[e.key] ??= []).push(e.value)
    return next(e)
  })
  return writes
}

test('a replay line sends only events Opus has not had, with the text of just those events', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE)
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(1)
  // Every id known: nothing goes out.
  await push(REPLAY(['e1']))
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(1)
  // One new id: one wake, with only that event.
  await push(REPLAY(['e1', 'e2']))
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(2)
  expect(rec.submitted[1]?.text).toContain('QUESTION tcli00001 q1')
  expect(rec.submitted[1]?.text).not.toContain('DONE tsched001')
  await push(REPLAY(['e1', 'e2']))
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(2)
})

test('a replay of events that still wait to go is not sent twice', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE)
  await push(REPLAY(['e1']))
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(1)
  expect(rec.submitted[0]?.text.split('DONE tsched001').length).toBe(2)
})

test('a refused wake does not mark its events sent: a replay meanwhile skips them, and the retry sends them', async ($, on) => {
  const { rec, clock, push, ctl } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  ctl.submit = () => ({ drop: 'busy' })
  await push(EVENTS_DONE)
  await clock.advance(3000)
  await push(REPLAY(['e1']))
  ctl.submit = text => ({ text })
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(1)
  await push(REPLAY(['e1']))
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(1)
})

test('sent ids survive a reload: the restarted watcher\'s replay sends only the new event', async ($, on) => {
  const { rec, clock, push } = engine(on)
  reloaded(on, { sent: { shape: 'sent-1', value: [{ id: 'e1', at: NOW - 60_000 }] } })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(rec.watchers[0]).toContain('--consume')
  await push(REPLAY(['e1']))
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(0)
  await push(REPLAY(['e1', 'e2']))
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(1)
  expect(rec.submitted[0]?.text).toContain('QUESTION tcli00001 q1')
  expect(rec.submitted[0]?.text).not.toContain('DONE tsched001')
})

test('ids older than 15 minutes are pruned, and at most 300 are kept', async ($, on) => {
  const { rec, clock, push } = engine(on)
  const many = Array.from({ length: 300 }, (_, i) => ({ id: `x${i}`, at: NOW - 60_000 }))
  const writes = reloaded(on, { sent: { shape: 'sent-1', value: [{ id: 'e1', at: NOW - 16 * 60_000 }, ...many] } })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await clock.settle()
  // e1 is too old to count: its replay goes out again.
  await push(REPLAY(['e1']))
  await clock.advance(3000)
  expect(rec.submitted.length).toBe(1)
  const kept = (writes.sent?.at(-1) as { value: { id: string }[] } | { id: string }[] | undefined)
  const list = Array.isArray(kept) ? kept : kept?.value ?? []
  expect(list.length).toBe(300)
  expect(list.at(-1)?.id).toBe('e1')
  expect(list.filter(x => x.id === 'e1').length).toBe(1)
  expect(list.some(x => x.id === 'x0')).toBe(false)
})

test('events handed to Opus by /foreman-off count as sent: a later replay skips them', async ($, on) => {
  const { rec, clock, push } = engine(on)
  await $.skill.prompt(SKILL as never)
  await push(BOARD_LINE)
  await push(EVENTS_DONE)
  const off = await $.command.run(COMMAND('foreman-off') as never)
  expect(off.context?.some(c => c.includes('DONE tsched001'))).toBe(true)
  await $.skill.prompt(SKILL as never)
  await push(REPLAY(['e1']))
  await clock.advance(5000)
  expect(rec.submitted.length).toBe(0)
})

test('the replay text is cut to the new events, keeps the open questions block, and stays whole when it cannot be split', () => {
  const evs = [{ id: 'e1', task: 'tsched001' }, { id: 'e2', task: 'tcli00001' }]
  const block = 'OPEN QUESTIONS (not answered yet):\n\nQUESTION from tdaemon01 (Daemon) — question_id q2\nWhich port?'
  const text = `${DONE_TEXT}\n\n---\n\n${QUESTION_TEXT}\n\n${block}`
  expect(eventsSubset(text, evs, new Set([1]))).toBe(`${QUESTION_TEXT}\n\n${block}`)
  expect(eventsSubset(text, evs, new Set([0]))).toBe(`${DONE_TEXT}\n\n${block}`)
  expect(eventsSubset(text, evs, new Set([0, 1]))).toBe(text)
  // A summary holding the separator: the parts do not match the events, so the whole text goes.
  const odd = `DONE tsched001 (x)\nSummary: a\n\n---\n\nb\n\n---\n\n${QUESTION_TEXT}`
  expect(eventsSubset(odd, evs, new Set([1]))).toBe(odd)
  // Parts that do not name their event's task: whole text.
  expect(eventsSubset(`${QUESTION_TEXT}\n\n---\n\n${DONE_TEXT}`, evs, new Set([1]))).toBe(`${QUESTION_TEXT}\n\n---\n\n${DONE_TEXT}`)
})

test('a session outside any repo claims the project a delegate call names', async ($, on) => {
  const { rec, ctl } = engine(on)
  // The session folder (/repo here, ~/Downloads in real use) is no repo; the named project is.
  ctl.snap = argv => (argv.includes('own') && argv.includes('/repo') ? { ok: false, error: 'not a git repo' } : { ok: true })
  on('tool.call', () => ({ result: {}, text: 'tsort0001  started  Cap the folder menu\nCall wait_any to get questions and results.' }))
  const ran = await $.tool.call({ tool: 'mcp__foreman__delegate_batch', project: '/work/sorter/', tasks: [] } as never)
  expect(rec.runs.some(r => r.includes('own') && r.includes('/work/sorter') && !r.includes('/work/sorter/'))).toBe(true)
  expect(rec.runs.some(r => r.includes('own') && r.includes('/repo'))).toBe(false)
  expect(rec.toasts.length).toBe(0)
  expect(rec.watchers.length).toBe(1)
  expect(JSON.stringify(rec.watchers[0])).toContain('/work/sorter')
  expect(ran.context?.some(c => c.includes('Do not call wait_any'))).toBe(true)
})
