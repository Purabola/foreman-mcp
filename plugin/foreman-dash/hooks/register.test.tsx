import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'foreman-dash',
  component: 'Pane',
  requestId: 'foreman',
  props: { title: 'Foreman', isFocused: false, bodyColumns: 120, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

const usage = { input: 12000, output: 800, reasoning: 300, cacheRead: 40000, cacheWrite: 0, cost: 0.0021 }
const BOARD = {
  project: '/repo',
  plan: { goal: 'Add dark mode', updated: '2026-12-08T03:00:00.000Z', steps: [
    { id: 's1', title: 'Theme tokens', status: 'done' },
    { id: 's2', title: 'Settings toggle', status: 'doing' },
  ] },
  tasks: [
    { id: 't1', title: 'theme tokens', state: 'running', mode: 'build', progress: 'tests written', waiting: '', files: [], depends_on: [], plan_step: 's1',
      created: '2026-12-08T03:00:00.000Z', started: null, lastAt: null, steps: 4, usage, openQuestion: null, questions: 0, session: 'ses_x' },
    { id: 't2', title: 'toggle ui', state: 'running', mode: 'build', progress: '', waiting: '', files: [], depends_on: [], plan_step: 's2',
      created: '2026-12-08T03:00:00.000Z', started: null, lastAt: null, steps: 2, usage, openQuestion: 'Store the choice in localStorage?', questions: 1, session: 'ses_y' },
  ],
  usage: { project: usage, today: usage, month: usage },
  talk: [{ t: '2026-12-08T03:00:01.000Z', from: 't2', to: 'OPUS', kind: 'question', text: 'Store the choice in localStorage?' }],
  maxParallel: 3, at: '',
}

function seed(on: any, isOn: boolean) {
  on('state.get', (_: unknown, e: { key: string }, next: any) => {
    if (e.key === 'isOn') return { value: { value: isOn, version: 1 } }
    if (e.key === 'board') return { value: { value: BOARD, version: 1 } }
    return next(e)
  })
}

test('edit tools are blocked in foreman mode, shell commands are not', async ($, on) => {
  seed(on, true)
  on('tool.call', () => ({ result: {} }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'abc', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))

  const edit = await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' })
  expect(String(edit.deny ?? edit.text ?? '')).toContain('Foreman mode is on')
  const sed = await $.tool.call({ tool: 'Bash', command: "sed -i '' s/a/b/ a.ts" })
  expect(sed.deny).toBeUndefined()
  const commit = await $.tool.call({ tool: 'Bash', command: 'git add -A && git commit -m wip' })
  expect(commit.deny).toBeUndefined()
  const ls = await $.tool.call({ tool: 'Bash', command: 'npm test 2>&1 | tail -5' })
  expect(ls.deny).toBeUndefined()
})

test('edits pass when foreman mode is off', async ($, on) => {
  seed(on, false)
  on('tool.call', () => ({ result: {} }))
  const edit = await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' })
  expect(edit.deny).toBeUndefined()
})

test('the dashboard shows counts, statuses and the plan', async ($, on) => {
  seed(on, true)
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /ASKING OPUS/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /WORKING/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Theme tokens/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /asking Opus/ })).toBeTruthy()
    await ui.unmount()
  }
})

const DETAIL = {
  meta: { id: 't2', title: 'toggle ui', state: 'running', mode: 'build', files: ['src/toggle.ts'], branch: 'foreman/t2', created: '2026-12-08T03:00:00.000Z', session: 'ses_y' },
  spec: 'Add a **toggle**.', usage,
  steps: [{ t: '2026-12-08T03:00:02.000Z', kind: 'tool', tool: 'read', status: 'completed', text: '{"path":"src/a.ts"}', output: 'export const a = 1' },
          { t: '2026-12-08T03:00:03.000Z', kind: 'text', text: 'Reading the settings page.' }],
  questions: [{ id: 'q1', question: 'Store the choice in localStorage?', options: ['localStorage', 'cookie'], my_default: 'localStorage', t: '2026-12-08T03:00:04.000Z', answer: null }],
  done: { summary: 'Added toggle.', risks: 'none' }, diffstat: ' src/toggle.ts | 3 +++',
}

for (const [tab, expectText] of [['plan', /Settings toggle/], ['builders', /Needs Opus/], ['diffs', /Choose a task/], ['talk', /Talk between/], ['usage', /This month/]] as const) {
  test(`the ${tab} tab draws`, async ($, on) => {
    on('state.get', (_: unknown, e: { key: string }, next: any) => {
      if (e.key === 'tab') return { value: { value: tab, version: 1 } }
      if (e.key === 'board') return { value: { value: BOARD, version: 1 } }
      return next(e)
    })
    for (const surface of ['desktop', 'terminal'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect(await ui.find({ type: 'Text', text: expectText })).toBeTruthy()
      await ui.unmount()
    }
  })
}

test('one builder in detail', async ($, on) => {
  on('state.get', (_: unknown, e: { key: string }, next: any) => {
    if (e.key === 'tab') return { value: { value: 'builders', version: 1 } }
    if (e.key === 'selected') return { value: { value: 't2', version: 1 } }
    if (e.key === 'board') return { value: { value: BOARD, version: 1 } }
    if (e.key === 'detail') return { value: { value: DETAIL, version: 1 } }
    return next(e)
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Waiting for Opus/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Reading the settings page/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /cache read/ })).toBeTruthy()
  await ui.unmount()
})

for (const cols of [36, 80, 150]) {
  test(`every tab draws at ${cols} columns`, async ($, on) => {
    let tab = 'dashboard'
    on('state.get', (_: unknown, e: { key: string }, next: any) => {
      if (e.key === 'tab') return { value: { value: tab, version: 1 } }
      if (e.key === 'board') return { value: { value: BOARD, version: 1 } }
      return next(e)
    })
    for (tab of ['dashboard', 'plan', 'builders', 'diffs', 'talk', 'usage']) {
      for (const surface of ['desktop', 'terminal'] as const) {
        const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: cols }, surface })
        expect(await ui.find({ type: 'Text', text: /^Foreman$/ })).toBeTruthy()
        await ui.unmount()
      }
    }
  })
  test(`builder detail draws at ${cols} columns`, async ($, on) => {
    on('state.get', (_: unknown, e: { key: string }, next: any) => {
      if (e.key === 'tab') return { value: { value: 'builders', version: 1 } }
      if (e.key === 'selected') return { value: { value: 't2', version: 1 } }
      if (e.key === 'board') return { value: { value: BOARD, version: 1 } }
      if (e.key === 'detail') return { value: { value: DETAIL, version: 1 } }
      return next(e)
    })
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: cols }, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /Reading the settings page/ })).toBeTruthy()
    await ui.unmount()
  })
}
