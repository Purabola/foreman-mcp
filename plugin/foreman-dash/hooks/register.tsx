import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Board, Detail, Tab, TaskRow, Usage, PlanStep, Step, TalkLine } from '../types'

// ── where things are ──
const NODE = '/opt/homebrew/bin/node'
const SNAP = '/Users/purabola/code/foreman-mcp/src/snapshot.js'
const PANE = 'foreman'
const P = 'foreman-dash' as const

// ── state (session-scoped, survives reloads) ──
const isOn = atom({ plugin: 'foreman-dash', key: 'isOn' } as const, false)
const tab = atom({ plugin: 'foreman-dash', key: 'tab' } as const, 'dashboard' as Tab)
const selected = atom({ plugin: 'foreman-dash', key: 'selected' } as const, null as string | null)
const board = atom({ plugin: 'foreman-dash', key: 'board' } as const, null as Board | null)
const detail = atom({ plugin: 'foreman-dash', key: 'detail' } as const, null as Detail | null)
const diffTask = atom({ plugin: 'foreman-dash', key: 'diffTask' } as const, null as string | null)
const diff = atom({ plugin: 'foreman-dash', key: 'diff' } as const, null as { task: string; text: string; cut: boolean } | null)
const error = atom({ plugin: 'foreman-dash', key: 'error' } as const, null as string | null)

const TABS: { id: Tab; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'plan', label: 'Plan' },
  { id: 'builders', label: 'Builders' },
  { id: 'diffs', label: 'Diffs' },
  { id: 'talk', label: 'Talk' },
  { id: 'usage', label: 'Usage' },
]

// ── edit guard: file-edit tools only; shell commands always pass ──
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const deny = (why: string) => ({
  deny: `Foreman mode is on: you plan, builders write code. ${why} Code changes go to builders: write a spec and use mcp__foreman__delegate (or reply to a builder) instead. The user can turn foreman mode off with /foreman-off.`,
})

// ── helpers ──
const fmtN = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))
const fmtCost = (c: number) => `$${c < 0.01 ? c.toFixed(4) : c.toFixed(3)}`
const ago = (iso: string | null, now: number) => {
  if (!iso) return ''
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`
}
const STATE_LABEL: Record<string, string> = {
  running: 'WORKING', queued: 'QUEUED', done: 'REVIEW', stopped: 'STOPPED', stalled: 'STALLED', failed: 'FAILED', merged: 'MERGED', discarded: 'DISCARDED', starting: 'STARTING',
}
const stateColor = (t: { state: string; openQuestion?: string | null; stalled?: boolean }) =>
  t.stalled ? 'error' : t.openQuestion ? 'warning' : t.state === 'running' ? 'claude' : t.state === 'done' ? 'success' : t.state === 'merged' ? 'merged' : ['stopped', 'failed'].includes(t.state) ? 'error' : 'inactive'
const stateWord = (t: { state: string; openQuestion?: string | null; stalled?: boolean }) => (t.stalled ? 'STALLED' : t.openQuestion ? 'ASKING OPUS' : STATE_LABEL[t.state] || t.state.toUpperCase())
const KIND: Record<string, string> = { spec: 'sent spec to', start: 'started', question: 'asks', answer: 'answered', progress: 'progress', done: 'finished, reports to', reply: 'follow-up to', claim: 'claims files', merged: 'merged', discarded: 'discarded', stopped: 'stopped', default: 'used default', plan: 'set the plan', plan_step: 'updated plan', note: 'sent a note to', stalled: 'stalled' }
const PLAN_MARK: Record<string, string> = { done: '[x]', doing: '[~]', blocked: '[!]', dropped: '[-]', todo: '[ ]' }
const totalTok = (u: Usage) => u.input + u.output + u.reasoning

async function snap($: any, args: string[]) {
  const r = await $.process.run([NODE, SNAP, ...args], { timeoutMs: 20000 })
  if (r.exitCode !== 0) throw new Error((r.stderr || 'snapshot failed').slice(0, 300))
  return JSON.parse(r.stdout)
}

let stopTimer: (() => void) | undefined
let lastBoard = ''
let lastDetail = ''
let busy = false

async function refresh($: any) {
  if (busy) return
  busy = true
  try {
    const cwd = await $.session.cwd()
    const b = await snap($, ['board', cwd])
    const s = JSON.stringify({ ...b, at: '' })
    if (s !== lastBoard) { lastBoard = s; await update($, board, () => b as Board) }
    const id = await read($, selected)
    if (id && (await read($, tab)) === 'builders') {
      const d = await snap($, ['detail', id])
      const ds = JSON.stringify(d)
      if (ds !== lastDetail) { lastDetail = ds; await update($, detail, () => (d.error ? null : (d as Detail))) }
    }
    if (await read($, error)) await update($, error, () => null)
  } catch (err) {
    await update($, error, () => String((err as Error).message || err))
  } finally {
    busy = false
  }
}

function startTimer($: any) {
  stopTimer?.()
  stopTimer = $.clock.every(2500, () => { void refresh($) })
  void refresh($)
}

async function turnOn($: any) {
  await update($, isOn, () => true)
  await $.ui.open({ id: PANE, title: 'Foreman' })
  startTimer($)
  $.ui.status('foreman: planning mode')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'foreman-dash', description: 'Open the foreman dashboard (builders, plan, diffs, usage)' })
    await $.command.register({ name: 'foreman-off', description: 'Leave foreman mode: allow edits again and stop the dashboard refresh' })
    if (await read($, isOn)) { startTimer($); $.ui.status('foreman: planning mode') }
    return next(e)
  })

  // /foreman (the skill) turns the mode on, typed or invoked by the model.
  on('skill.prompt', { skill: 'foreman' }, async ($, e, next) => {
    await turnOn($)
    return next(e)
  })

  on('command.run', { command: 'foreman-dash' }, async $ => {
    let placed = true
    try {
      const opened = await $.ui.open({ id: PANE, title: 'Foreman' })
      placed = opened.isPlaced
    } catch { placed = false }
    try { startTimer($) } catch { /* the pane still draws the last data */ }
    return { text: placed ? 'Foreman dashboard opened.' : 'Foreman dashboard: this window could not place the pane. Try again from the main window.' }
  }).catch(() => ({ text: 'Foreman dashboard: opening failed. Run /foreman-dash again.' }))

  on('command.run', { command: 'foreman-off' }, async $ => {
    await update($, isOn, () => false)
    stopTimer?.(); stopTimer = undefined
    $.ui.status(undefined)
    return { text: 'Foreman mode is off. Edits are allowed again. /foreman-dash still opens the dashboard.' }
  }).catch(() => ({ text: 'Foreman mode: could not switch off cleanly. Run /foreman-off again.' }))

  on('tool.call', async ($, e, next) => {
    if (!(await read($, isOn))) return next(e)
    const tool = String(e.tool)
    if (EDIT_TOOLS.has(tool)) return deny(`${tool} is blocked.`)
    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'foreman-dash: the edit guard failed, so the call was blocked. Try again or run /foreman-off.' }))

  // ── drawing ──
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Code, Markdown, Progress } = $.ui.resolve(e)
    const [cur, b, sel, det, dTask, dif, err, mode] = await Promise.all([
      read($, tab), read($, board), read($, selected), read($, detail), read($, diffTask), read($, diff), read($, error), read($, isOn),
    ])
    const now = Date.now()
    // Widths are in text columns. Lay out by the pane's own width.
    const cols = Math.max(30, Number((e.props as { bodyColumns?: number })?.bodyColumns) || 80)
    const isWide = cols >= 110
    const isNarrow = cols < 72
    const tasks = b?.tasks ?? []
    const open = tasks.filter(t => !['merged', 'discarded'].includes(t.state))
    const working = open.filter(t => t.state === 'running')
    const asking = open.filter(t => t.openQuestion)
    const queued = open.filter(t => t.state === 'queued')
    const review = open.filter(t => t.state === 'done')
    const broken = open.filter(t => ['stopped', 'failed'].includes(t.state))

    const go = (t: Tab) => update($, tab, () => t)
    const openBuilder = async (id: string) => {
      lastDetail = ''
      await update($, selected, () => id)
      await update($, detail, () => null)
      await update($, tab, () => 'builders')
      void refresh($)
    }
    const loadDiff = async (id: string) => {
      await update($, diffTask, () => id)
      await update($, diff, () => null)
      try {
        const r = await snap($, ['diff', id])
        await update($, diff, () => ({ task: id, text: r.diff || '', cut: !!r.cut }))
      } catch (x) { await update($, error, () => String((x as Error).message)) }
    }
    const stop = async (id: string) => { await snap($, ['stop', id]); void refresh($) }
    const openOpenCode = async () => { await $.process.run(['open', '-a', 'OpenCode']) }

    const section = (title: string, children: any, right?: any) => (
      <Box flexDirection="column" gap="sm" padding="md" borderStyle="round" borderColor="subtle">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
          <Box flexShrink={1} minWidth={0}><Text weight="semibold" wrap="truncate-end">{title}</Text></Box>
          {right ?? <Text> </Text>}
        </Box>
        {children}
      </Box>
    )

    const taskSub = (t: TaskRow) =>
      t.openQuestion ? `Q: ${t.openQuestion}` : t.state === 'queued' ? t.waiting : t.progress || (t.lastAt ? `last activity ${ago(t.lastAt, now)}` : 'starting…')
    const taskLine = (t: TaskRow, withButton = true) => isNarrow ? (
      <Box key={`row-${t.id}`} flexDirection="column">
        <Text wrap="truncate-end"><Text color={stateColor(t)} weight="semibold" size="footnote">{stateWord(t)}</Text>  {t.title}</Text>
        <Text dimColor size="footnote" wrap="truncate-end">{taskSub(t)}</Text>
        <Box flexDirection="row" gap="sm" alignItems="center" flexWrap="wrap">
          <Text tabular dimColor size="footnote">{fmtN(totalTok(t.usage))} tok · {fmtCost(t.usage.cost)}</Text>
          {withButton && <Button key={`open-${t.id}`} label="Details" plain onPress={() => openBuilder(t.id)} />}
        </Box>
      </Box>
    ) : (
      <Box key={`row-${t.id}`} flexDirection="row" gap="sm" alignItems="center">
        <Box width={12} flexShrink={0}><Text color={stateColor(t)} weight="semibold" size="footnote" wrap="truncate-end">{stateWord(t)}</Text></Box>
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
          <Text wrap="truncate-end">{t.title}<Text dimColor>  {t.id}{t.mode === 'scout' ? ' · scout' : ''}</Text></Text>
          <Text dimColor size="footnote" wrap="truncate-end">{taskSub(t)}</Text>
        </Box>
        <Box width={11} flexShrink={0} flexDirection="column" alignItems="flex-end">
          <Text tabular size="footnote">{fmtN(totalTok(t.usage))} tok</Text>
          <Text tabular dimColor size="footnote">{fmtCost(t.usage.cost)}</Text>
        </Box>
        {withButton && <Box flexShrink={0}><Button key={`open-${t.id}`} label="Details" variant="secondary" onPress={() => openBuilder(t.id)} /></Box>}
      </Box>
    )

    // ── header + tabs ──
    const header = (
      <Box flexDirection="column" gap="sm">
        <Box flexDirection={isNarrow ? 'column' : 'row'} justifyContent="space-between" alignItems={isNarrow ? 'flex-start' : 'center'} gap="sm">
          <Box flexDirection="column" flexShrink={1} minWidth={0}>
            <Text size="heading" weight="semibold">Foreman</Text>
            <Text dimColor size="footnote" wrap="truncate-start">
              {b?.project ?? 'not in a git repo'} · {mode ? 'planning mode on (edits blocked)' : 'planning mode off'}
            </Text>
          </Box>
          <Button key="oc" label="Open OpenCode" variant="secondary" onPress={openOpenCode} />
        </Box>
        <Box flexDirection="row" gap="xs" flexWrap="wrap">
          {TABS.map(t => (
            <Button key={`tab-${t.id}`} label={t.id === cur ? `● ${t.label}` : t.label} variant={t.id === cur ? 'primary' : 'secondary'} onPress={() => go(t.id)} />
          ))}
        </Box>
        {err && <Text color="error" size="footnote">Could not read foreman data: {err}</Text>}
      </Box>
    )

    // ── dashboard ──
    const counter = (n: number, label: string, color: string) => (
      <Box flexDirection="column" width={isNarrow ? 14 : 18} flexShrink={0}>
        <Text size="title" weight="bold" tabular color={n ? color : 'inactive'}>{String(n)}</Text>
        <Text size="footnote" dimColor wrap="wrap">{label}</Text>
      </Box>
    )
    const plan = b?.plan
    const planDone = plan ? plan.steps.filter(s => s.status === 'done').length : 0
    const planLive = plan ? plan.steps.filter(s => s.status !== 'dropped').length : 0
    const dashboard = (
      <Box flexDirection="column" gap="md">
        <Box flexDirection="row" gap={isNarrow ? 'sm' : 'md'} rowGap="sm" flexWrap="wrap" padding="md" borderStyle="round" borderColor="subtle">
          {counter(working.length, b?.maxParallel && !isNarrow ? `working (of ${b.maxParallel})` : 'working', 'claude')}
          {counter(asking.length, 'asking Opus', 'warning')}
          {counter(queued.length, 'queued', 'text')}
          {counter(review.length, 'ready for review', 'success')}
          {counter(broken.length, 'stopped / failed', 'error')}
          <Box flexDirection="column" width={isNarrow ? 14 : 22} flexShrink={0}>
            <Text size="title" weight="bold" tabular>{fmtCost(b?.usage.project.cost ?? 0)}</Text>
            <Text size="footnote" dimColor>{fmtN(totalTok(b?.usage.project ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }))} tok, project</Text>
          </Box>
        </Box>

        <Box flexDirection={isWide ? 'row' : 'column'} gap="md">
          <Box flexDirection="column" width={isWide ? '62%' : '100%'} flexShrink={1} minWidth={0}>
            {section('Builders', open.length
              ? <Box flexDirection="column" gap="sm">{open.map(t => taskLine(t))}</Box>
              : <Text dimColor>No open builder tasks. Opus starts them with delegate.</Text>,
              <Button key="all-b" label="All builders" plain onPress={() => go('builders')} />)}
          </Box>
          <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
            {section('Plan', plan
              ? <Box flexDirection="column" gap="xs">
                  <Text size="footnote" wrap="wrap">{plan.goal}</Text>
                  <Progress label="Plan progress" value={planDone} max={Math.max(1, planLive)} valueText={`${planDone} of ${planLive} steps done`} color="success" />
                  {plan.steps.slice(0, 10).map((s: PlanStep) => (
                    <Text key={`ps-${s.id}`} size="footnote" dimColor={s.status === 'done' || s.status === 'dropped'} strikethrough={s.status === 'dropped'}>
                      <Text mono>{PLAN_MARK[s.status] ?? '[ ]'}</Text> {s.title}
                    </Text>
                  ))}
                  {plan.steps.length > 10 && <Text dimColor size="footnote">+{plan.steps.length - 10} more on the Plan tab</Text>}
                </Box>
              : <Text dimColor>No plan yet. Opus sets it with the plan tool.</Text>,
              <Button key="all-p" label="Full plan" plain onPress={() => go('plan')} />)}
          </Box>
        </Box>

        {section('Latest talk', (b?.talk ?? []).length
          ? <Box flexDirection="column" gap="xs">{(b?.talk ?? []).slice(-6).map((l, i) => talkLine(l, i, true))}</Box>
          : <Text dimColor>Nothing yet.</Text>,
          <Button key="all-t" label="All talk" plain onPress={() => go('talk')} />)}
      </Box>
    )

    function who(id: string) {
      if (id === 'OPUS') return 'Opus'
      if (id === 'USER') return 'You'
      if (id === 'PLAN') return 'plan'
      const t = tasks.find(x => x.id === id)
      return t ? t.title : id
    }
    function talkLine(l: TalkLine, i: number, short = false) {
      const fromOpus = l.from === 'OPUS' || l.from === 'USER'
      const verb = KIND[l.kind] ?? l.kind
      const target = ['spec', 'answer', 'reply', 'question', 'done', 'note'].includes(l.kind) ? ` ${who(l.to)}` : ''
      const text = short ? l.text.split('\n')[0] : l.text
      return (
        <Box key={`talk-${i}-${l.t}`} flexDirection="column" paddingLeft={fromOpus ? 0 : 'lg'}>
          <Text size="footnote">
            <Text dimColor tabular>{l.t.slice(11, 19)}  </Text>
            <Text weight="semibold" color={fromOpus ? 'claude' : l.kind === 'question' ? 'warning' : 'text'}>{who(l.from)}</Text>
            <Text dimColor> {verb}{target}</Text>
          </Text>
          <Text size="footnote" wrap={short ? 'truncate-end' : 'wrap'} maxLines={short ? 1 : 12}>{text}</Text>
        </Box>
      )
    }

    // ── plan tab ──
    const planTab = section('Plan', plan
      ? <Box flexDirection="column" gap="sm">
          <Markdown text={`**Goal:** ${plan.goal}`} />
          <Progress label="Plan progress" value={planDone} max={Math.max(1, planLive)} valueText={`${planDone} of ${planLive} steps done`} color="success" />
          {plan.steps.map((s: PlanStep) => {
            const st = tasks.filter(t => t.plan_step === s.id)
            return (
              <Box key={`pl-${s.id}`} flexDirection="column" paddingY="xs">
                <Text strikethrough={s.status === 'dropped'} dimColor={s.status === 'dropped'}>
                  <Text mono>{PLAN_MARK[s.status] ?? '[ ]'}</Text> <Text weight="semibold">{s.title}</Text>
                  <Text dimColor size="footnote">  {s.status}{s.id ? ` · ${s.id}` : ''}</Text>
                </Text>
                {s.note && <Text size="footnote" dimColor wrap="wrap">{s.note}</Text>}
                {st.map(t => (
                  <Box key={`plt-${t.id}`} flexDirection="row" gap="sm" paddingLeft={isNarrow ? 'sm' : 'lg'} alignItems="center" flexWrap="wrap">
                    <Text size="footnote" color={stateColor(t)}>{stateWord(t)}</Text>
                    <Text size="footnote" wrap="truncate-end">{t.title}</Text>
                    <Button key={`plo-${t.id}`} label="Details" plain onPress={() => openBuilder(t.id)} />
                  </Box>
                ))}
              </Box>
            )
          })}
          <Text dimColor size="footnote">Updated {ago(plan.updated, now)}</Text>
        </Box>
      : <Text dimColor>No plan yet. Opus sets it with the plan tool when work starts.</Text>)

    // ── builders tab: list or one builder in full ──
    const stepView = (s: Step, i: number) => (
      <Box key={`st-${i}`} flexDirection="column" paddingY="xs">
        <Text size="footnote">
          <Text dimColor tabular>{s.t ? s.t.slice(11, 19) : '--:--:--'}  </Text>
          <Text weight="semibold" color={s.kind === 'error' ? 'error' : s.kind === 'text' ? 'text' : 'suggestion'}>
            {s.kind === 'tool' ? `${s.tool} ${s.status === 'completed' ? '' : `(${s.status})`}` : s.kind === 'text' ? 'says' : 'error'}
          </Text>
        </Text>
        {s.kind === 'tool'
          ? <Box flexDirection="column" paddingLeft="lg">
              <Text mono size="footnote" wrap="truncate-end" maxLines={2}>{s.text}</Text>
              {s.output ? <Text mono dimColor size="caption" maxLines={4} wrap="wrap">{s.output}</Text> : null}
            </Box>
          : <Box paddingLeft="lg"><Text size="footnote" wrap="wrap" maxLines={10}>{s.text}</Text></Box>}
      </Box>
    )
    let buildersTab
    if (sel) {
      const d = det
      const row = tasks.find(t => t.id === sel)
      buildersTab = (
        <Box flexDirection="column" gap="md">
          <Box flexDirection="row" gap="sm" alignItems="center" flexWrap="wrap">
            <Button key="back" label={isNarrow ? 'Back' : 'Back to all builders'} variant="secondary" onPress={() => update($, selected, () => null)} />
            {row?.state === 'running' && <Button key="stop" label="Stop builder" variant="secondary" onPress={() => stop(sel)} />}
            {d?.meta.branch && <Button key="dif" label="View diff" variant="secondary" onPress={async () => { await loadDiff(sel); await go('diffs') }} />}
          </Box>
          {!d ? <Text dimColor>Loading {sel}…</Text> : (
            <Box flexDirection="column" gap="md">
              <Box flexDirection="column">
                <Text size="heading" weight="semibold">{d.meta.title}</Text>
                <Text size="footnote">
                  <Text color={stateColor({ state: d.meta.state, openQuestion: d.questions.find(q => !q.answer)?.question })} weight="semibold">
                    {stateWord({ state: d.meta.state, openQuestion: d.questions.find(q => !q.answer)?.question })}
                  </Text>
                  <Text dimColor>  {d.meta.id} · {d.meta.mode} · {d.meta.branch ?? 'main checkout'} · started {ago(d.meta.started ?? d.meta.created, now)} · OpenCode session {d.meta.session}</Text>
                </Text>
                {d.meta.state === 'queued' && <Text color="warning" size="footnote">{d.meta.waiting}</Text>}
              </Box>
              <Box flexDirection="row" gap="lg" flexWrap="wrap">
                <Text size="footnote" tabular>input {fmtN(d.usage.input)}</Text>
                <Text size="footnote" tabular>output {fmtN(d.usage.output)}</Text>
                <Text size="footnote" tabular>reasoning {fmtN(d.usage.reasoning)}</Text>
                <Text size="footnote" tabular>cache read {fmtN(d.usage.cacheRead)}</Text>
                <Text size="footnote" tabular weight="semibold">{fmtCost(d.usage.cost)}</Text>
              </Box>
              {d.questions.length > 0 && section(`Questions to Opus (${d.questions.length})`,
                <Box flexDirection="column" gap="sm">
                  {d.questions.map(q => (
                    <Box key={`q-${q.id}`} flexDirection="column">
                      <Text size="footnote" weight="semibold" color="warning">Q {q.question}</Text>
                      {q.options?.length ? <Text size="footnote" dimColor wrap="wrap">Options: {q.options.join(' | ')}</Text> : null}
                      <Text size="footnote" dimColor>Builder default: {q.my_default}</Text>
                      <Text size="footnote" color={q.answer ? 'claude' : 'warning'}>{q.answer ? `Opus: ${q.answer}` : 'Waiting for Opus…'}</Text>
                    </Box>
                  ))}
                </Box>)}
              {d.done && section('Result', <Box flexDirection="column" gap="xs">
                <Markdown text={d.done.summary} />
                {d.done.risks ? <Text size="footnote" color="warning" wrap="wrap">Risks: {d.done.risks}</Text> : null}
                {d.diffstat ? <Code source={d.diffstat} /> : null}
              </Box>)}
              {section(`Steps (${d.steps.length}, newest last)`, d.steps.length
                ? <Box flexDirection="column">{d.steps.slice(-60).map(stepView)}</Box>
                : <Text dimColor>No steps yet.</Text>)}
              {section('Spec from Opus', <Markdown text={d.spec} />)}
            </Box>
          )}
        </Box>
      )
    } else {
      const groups: [string, TaskRow[]][] = [
        ['Needs Opus', asking], ['Working', working.filter(t => !t.openQuestion)], ['Queued', queued],
        ['Ready for review', review], ['Stopped or failed', broken], ['Finished', tasks.filter(t => ['merged', 'discarded'].includes(t.state)).slice(0, 15)],
      ]
      buildersTab = (
        <Box flexDirection="column" gap="md">
          {tasks.length === 0 && <Text dimColor>No builder tasks for this project yet.</Text>}
          {groups.filter(([, l]) => l.length).map(([name, l]) => section(`${name} (${l.length})`, <Box flexDirection="column" gap="sm">{l.map(t => taskLine(t))}</Box>))}
        </Box>
      )
    }

    // ── diffs tab ──
    const withBranch = tasks.filter(t => t.mode === 'build' && !['queued', 'discarded'].includes(t.state))
    const diffsTab = (
      <Box flexDirection="column" gap="md">
        {section('Choose a task', withBranch.length
          ? <Box flexDirection="row" gap="xs" flexWrap="wrap">
              {withBranch.slice(0, 20).map(t => (
                <Button key={`dt-${t.id}`} label={`${t.id === dTask ? '● ' : ''}${t.title}`} variant={t.id === dTask ? 'primary' : 'secondary'} onPress={() => loadDiff(t.id)} />
              ))}
            </Box>
          : <Text dimColor>No build tasks with changes yet.</Text>)}
        {dTask && section(`Diff: ${who(dTask)}`,
          !dif || dif.task !== dTask ? <Text dimColor>Loading diff…</Text>
            : dif.text ? <Box flexDirection="column" gap="xs">
                <Code source={dif.text} format="diff" wrap="truncate-end" />
                {dif.cut && <Text color="warning" size="footnote">Diff cut at 90,000 characters.</Text>}
              </Box>
            : <Text dimColor>No changes on this branch yet.</Text>,
          <Button key="rd" label="Refresh" plain onPress={() => loadDiff(dTask)} />)}
      </Box>
    )

    // ── talk tab ──
    const talkTab = section('Talk between Opus and the builders', (b?.talk ?? []).length
      ? <Box flexDirection="column" gap="sm">{(b?.talk ?? []).slice(-80).map((l, i) => talkLine(l, i))}</Box>
      : <Text dimColor>Nothing yet.</Text>)

    // ── usage tab ──
    const usageRow = (label: string, u: Usage) => isNarrow ? (
      <Box key={`u-${label}`} flexDirection="column">
        <Text size="footnote" weight="semibold" wrap="truncate-end">{label}  <Text tabular>{fmtCost(u.cost)}</Text></Text>
        <Text size="footnote" dimColor tabular wrap="wrap">in {fmtN(u.input)} · out {fmtN(u.output)} · reason {fmtN(u.reasoning)} · cache {fmtN(u.cacheRead)}</Text>
      </Box>
    ) : (
      <Box key={`u-${label}`} flexDirection="row" gap="sm">
        <Box width={16} flexShrink={1} minWidth={0}><Text size="footnote" weight="semibold" wrap="truncate-end">{label}</Text></Box>
        <Box width={9} flexShrink={0} alignItems="flex-end"><Text size="footnote" tabular>{fmtN(u.input)}</Text></Box>
        <Box width={9} flexShrink={0} alignItems="flex-end"><Text size="footnote" tabular>{fmtN(u.output)}</Text></Box>
        <Box width={9} flexShrink={0} alignItems="flex-end"><Text size="footnote" tabular>{fmtN(u.reasoning)}</Text></Box>
        <Box width={10} flexShrink={0} alignItems="flex-end"><Text size="footnote" tabular>{fmtN(u.cacheRead)}</Text></Box>
        <Box width={9} flexShrink={0} alignItems="flex-end"><Text size="footnote" tabular weight="semibold">{fmtCost(u.cost)}</Text></Box>
      </Box>
    )
    const usageHead = isNarrow ? <Text size="caption" dimColor>tokens: in · out · reasoning · cache read</Text> : (
      <Box flexDirection="row" gap="sm">
        {[['', 16], ['input', 9], ['output', 9], ['reasoning', 9], ['cache read', 10], ['cost', 9]].map(([head, w], i) => (
          <Box key={`uh-${i}`} width={w as number} flexShrink={i === 0 ? 1 : 0} minWidth={0} alignItems={i === 0 ? 'flex-start' : 'flex-end'}>
            <Text size="caption" dimColor wrap="truncate-end">{head as string}</Text>
          </Box>
        ))}
      </Box>
    )
    const usageTab = (
      <Box flexDirection="column" gap="md">
        {section('DeepSeek usage totals', b ? <Box flexDirection="column" gap="xs">
          {usageHead}
          {usageRow('This project', b.usage.project)}
          {usageRow('Today', b.usage.today)}
          {usageRow('This month', b.usage.month)}
          <Text size="caption" dimColor>Today and this month count every project, by the day each task started. Prices come from OpenRouter through OpenCode.</Text>
        </Box> : <Text dimColor>Loading…</Text>)}
        {section('Per builder (this project)', tasks.length ? <Box flexDirection="column" gap="xs">
          {usageHead}
          {[...tasks].sort((a, z) => z.usage.cost - a.usage.cost).slice(0, 40).map(t => usageRow(t.title, t.usage))}
        </Box> : <Text dimColor>No builders yet.</Text>)}
      </Box>
    )

    const body = cur === 'plan' ? planTab : cur === 'builders' ? buildersTab : cur === 'diffs' ? diffsTab : cur === 'talk' ? talkTab : cur === 'usage' ? usageTab : dashboard
    return (
      <Box flexDirection="column" gap="md" padding="md">
        {header}
        {body}
      </Box>
    )
  })
}
