// Drawings: the batch card, its summary, the compact card, the question card,
// the warning and event lines, the pane and its widget. Colours are theme keys
// only, and every state carries its mark beside its hue.
import type { Elements, RenderElement } from 'claude-code'

import type { Board, QuestionCard, Task, UiState } from '../types'
import {
  HUE, MARK, ORDER, countBy, fmtCost, fmtMin, planCounts, spanMinutes, stateWord, stepLine,
  sumCost, summaryText, waves,
} from './model'

export type Ui = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button' | 'Input' | 'Progress'>

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// ── chat: batch card ──

export type CardActs = { open: () => unknown; showPane: () => unknown }

export function batchCard(ui: Ui, name: string, tasks: Task[], all: Task[], acts: CardActs): RenderElement {
  const { Box, Text, Button } = ui
  if (!tasks.length) {
    return (
      <Box borderStyle="round" borderColor="subtle" paddingX={1}>
        <Text dimColor>{MARK.queued} Builders are starting. This card fills in when foreman lists them.</Text>
      </Box>
    )
  }
  const ws = waves(tasks, all)
  const showWaveNames = ws.length > 1 || ws.some(w => w.after)
  const last = ws[ws.length - 1]?.tasks.at(-1)?.id
  const rows: RenderElement[] = []
  for (const w of ws) {
    if (showWaveNames) {
      rows.push(
        <Box key={`wave-${w.n}`} flexDirection="row">
          <Box width={3} flexShrink={0}><Text mono color="subtle">│</Text></Box>
          <Text size="caption" color="inactive" wrap="truncate-end">Wave {String(w.n)}{w.after ? ` · ${w.after}` : ''}</Text>
        </Box>,
      )
    }
    for (const t of w.tasks) rows.push(taskRow(ui, t, t.id === last))
  }
  return (
    <Box borderStyle="round" borderColor="subtle" paddingX={1} flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between" gap="sm">
        <Box flexShrink={1} minWidth={0}>
          <Text size="footnote" dimColor wrap="truncate-end">
            <Text bold color="text">{name}</Text> · {plural(tasks.length, 'task')} · {plural(ws.length, 'wave')}
          </Text>
        </Box>
        <Text size="footnote" dimColor tabular>{fmtMin(spanMinutes(tasks))} · {fmtCost(sumCost(tasks))}</Text>
      </Box>
      {rows}
      <Box flexDirection="row" gap="md">
        <Button key="open" plain label="Open in foreman" onPress={acts.open} />
        <Button key="pane" plain label="Show pane" onPress={acts.showPane} />
      </Box>
    </Box>
  )
}

function taskRow(ui: Ui, t: Task, isLast: boolean): RenderElement {
  const { Box, Text } = ui
  const faint = t.ui === 'queued'
  return (
    <Box key={`row-${t.id}`} flexDirection="row">
      <Box width={3} flexShrink={0} flexDirection="column">
        <Text mono color={t.ui === 'merged' ? 'success' : 'subtle'}>{isLast ? '└─' : '├─'}</Text>
        <Text mono color="subtle">{isLast ? ' ' : '│'}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
        <Box flexDirection="row" gap="sm">
          <Text color={HUE[t.ui]} bold>{MARK[t.ui]}</Text>
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Text wrap="truncate-end" color={faint ? 'inactive' : t.ui === 'merged' ? 'subtle' : 'text'}>{t.title}</Text>
          </Box>
          <Text color={HUE[t.ui]} size="footnote" weight="semibold">{stateWord(t)}</Text>
        </Box>
        <Text color="inactive" size="footnote" wrap="truncate-end">{stepLine(t)}</Text>
      </Box>
    </Box>
  )
}

/** The card once its tasks are finished: one line. A check only when every task merged. */
export function summaryLine(ui: Ui, name: string, tasks: Task[]): RenderElement {
  const { Box, Text } = ui
  const text = summaryText(name, tasks)
  const allMerged = tasks.every(t => t.ui === 'merged')
  return (
    <Box borderStyle="round" borderColor="subtle" paddingX={1} flexDirection="row" gap="sm">
      <Text color={allMerged ? HUE.merged : HUE.failed} bold>{allMerged ? MARK.merged : MARK.failed}</Text>
      <Box flexShrink={1} minWidth={0}>
        <Text dimColor wrap="truncate-end"><Text bold color="text">{name}</Text>{text.slice(name.length)}</Text>
      </Box>
    </Box>
  )
}

/** A card whose tasks never came to this project's board (a scout, another repo). */
export function notHereLine(ui: Ui): RenderElement {
  const { Text } = ui
  return <Text dimColor size="footnote">Not a build task in this project: no card here.</Text>
}

/** The phone's card: name, tasks, cost, then a mark and count per state. */
export function compactCard(ui: Ui, name: string, tasks: Task[]): RenderElement {
  const { Box, Text } = ui
  const c = countBy(tasks)
  const shown = ORDER.filter(s => c[s] > 0)
  return (
    <Box borderStyle="round" borderColor="subtle" paddingX={1} flexDirection="column">
      <Text><Text bold>{name}</Text> · {plural(tasks.length, 'task')} · {fmtCost(sumCost(tasks))}</Text>
      <Box flexDirection="row" gap="md" flexWrap="wrap">
        {shown.length ? shown.map(s => <Text size="footnote" color={HUE[s]}>{MARK[s]} {String(c[s])}</Text>) : <Text size="footnote" dimColor>No builders yet</Text>}
      </Box>
    </Box>
  )
}

// ── chat: product question ──

export type AskActs = { answer: (text: string) => unknown; draft: (text: string) => unknown; send: () => unknown }

export function questionCard(ui: Ui, q: QuestionCard, acts: AskActs, canType: boolean): RenderElement {
  const { Box, Text, Button, Input } = ui
  const body: RenderElement[] = []
  if (q.answer !== null) {
    body.push(<Text color="success">{MARK.merged} Sent to the builder: {q.answer}</Text>)
  } else if (q.sending) {
    body.push(<Text dimColor>Sending your answer to the builder…</Text>)
  } else if (q.isClosed) {
    body.push(<Text dimColor>Closed: the question was answered without you, or the builder stopped.</Text>)
  } else {
    if (q.choices.length) {
      body.push(
        <Box key="choices" flexDirection="row" gap="sm" flexWrap="wrap">
          {q.choices.map((c, i) => <Button key={`choice-${i}`} label={c} onPress={() => acts.answer(c)} />)}
        </Box>,
      )
    }
    if (canType) {
      body.push(
        <Box key="typed" flexDirection="row" gap="sm" alignItems="center">
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Input key="answer" placeholder="Or type an answer…" submitLabel="send to builder" onInput={v => acts.draft(v)} onSubmit={v => acts.answer(v)} />
          </Box>
          <Button key="send" variant="primary" label="Send to builder" onPress={acts.send} />
        </Box>,
      )
    } else if (q.choices.length) {
      body.push(<Text dimColor size="footnote">Or type your answer in the chat.</Text>)
    } else {
      // The phone has no text field: offer the builder's default, else only the chat.
      const fallback = (q.myDefault ?? '').trim()
      if (fallback) body.push(<Button key="default" label={`Use the builder's default (${fallback})`} onPress={() => acts.answer(fallback)} />)
      body.push(<Text dimColor size="footnote">Or reply in the chat and Opus passes it on.</Text>)
    }
    if (q.error) body.push(<Text color="error">{MARK.failed} Not sent: {q.error}</Text>)
  }
  return (
    <Box borderStyle="round" borderColor="warning" paddingX={1} flexDirection="column" gap="xs">
      <Text color="warning" size="footnote" weight="semibold">{MARK.asking} Product question for you · from {q.title}, passed on by Opus</Text>
      <Text>{q.question}</Text>
      {q.context ? <Text dimColor size="footnote">{q.context}</Text> : <Text dimColor size="footnote">The builder waits for your answer.</Text>}
      {body}
    </Box>
  )
}

// ── chat: lines ──

export function editWarning(ui: Ui, path: string): RenderElement {
  const { Text } = ui
  return <Text color="warning">Opus edited {path} directly. In foreman mode, builders write the code.</Text>
}

export function eventRows(ui: Ui, lines: { title: string; phrase: string }[]): RenderElement {
  const { Box, Text } = ui
  return (
    <Box flexDirection="column">
      {lines.map(l => (
        <Box flexDirection="row">
          <Box width={2} flexShrink={0}><Text mono color="subtle">│</Text></Box>
          <Box flexShrink={1} minWidth={0}><Text dimColor><Text bold color="text">{l.title}</Text> {l.phrase}</Text></Box>
        </Box>
      ))}
    </Box>
  )
}

// ── pane ──

export type PaneActs = {
  stop: (id: string) => unknown
  note: (id: string) => unknown
  sendNote: (id: string, text: string) => unknown
  open: (id?: string) => unknown
}

export type PaneData = {
  board: Board | null
  /** The current run's tasks (runTasks): what the groups and counts show. */
  tasks: Task[]
  role: 'off' | 'owner' | 'peer'
  finished: boolean
  noteFor: string | null
  flash: string | null
  error: string | null
}

const GROUPS: { state: UiState; name: string }[] = [
  { state: 'asking', name: 'Asking' },
  { state: 'building', name: 'Building' },
  { state: 'review', name: 'To review' },
  { state: 'failed', name: 'Failed' },
  { state: 'queued', name: 'Queued' },
  { state: 'merged', name: 'Merged' },
]
const MERGED_SHOWN = 6
const PLAN_MARK: Record<string, { mark: string; hue: 'success' | 'claude' | 'inactive' | 'warning' }> = {
  done: { mark: '✓', hue: 'success' },
  doing: { mark: '●', hue: 'claude' },
  blocked: { mark: '!', hue: 'warning' },
  dropped: { mark: '–', hue: 'inactive' },
  todo: { mark: '○', hue: 'inactive' },
}

export function pane(ui: Ui, d: PaneData, acts: PaneActs): RenderElement {
  const { Box, Text, Progress } = ui
  const b = d.board
  const parts: RenderElement[] = []
  parts.push(
    <Box key="head" flexDirection="row" justifyContent="space-between" gap="sm">
      <Text bold>Foreman</Text>
      <Box flexShrink={1} minWidth={0}><Text dimColor wrap="truncate-start">{b?.projectName ?? ''}</Text></Box>
    </Box>,
  )
  if (d.role === 'off') parts.push(<Text dimColor>Foreman is off in this session. Run /foreman to start it.</Text>)
  if (d.role === 'peer') parts.push(<Text dimColor>Another session runs foreman in this project. This view is read-only.</Text>)
  if (!b) {
    if (d.role !== 'off') parts.push(<Text dimColor>Reading the board…</Text>)
  } else {
    if (d.finished) parts.push(<Text color="success">{MARK.merged} Done: {summaryText(b.projectName, d.tasks).slice(b.projectName.length + 3)}</Text>)
    if (b.plan && b.plan.steps.length) {
      const { done, total } = planCounts(b.plan)
      parts.push(
        <Box key="plan" flexDirection="column">
          {b.plan.goal ? <Text dimColor size="footnote" wrap="wrap">{b.plan.goal}</Text> : <Text dimColor size="footnote">Plan</Text>}
          <Progress label="Plan" value={done} max={Math.max(1, total)} valueText={`${done} of ${total} steps`} color="success" />
          {b.plan.steps.map(s => {
            const pm = PLAN_MARK[s.status] ?? { mark: '○', hue: 'inactive' as const }
            return (
              <Box flexDirection="row" gap="sm">
                <Text color={pm.hue} bold>{pm.mark}</Text>
                <Box flexShrink={1} minWidth={0}>
                  <Text size="footnote" color={s.status === 'done' ? 'subtle' : s.status === 'todo' || s.status === 'dropped' ? 'inactive' : 'text'} strikethrough={s.status === 'dropped'}>{s.title}</Text>
                </Box>
              </Box>
            )
          })}
        </Box>,
      )
    } else {
      parts.push(<Text dimColor size="footnote">No plan yet. Opus sets it with the plan tool.</Text>)
    }
    if (!d.tasks.length) parts.push(<Text dimColor size="footnote">No builders yet.</Text>)
    for (const g of GROUPS) {
      let list = d.tasks.filter(t => t.ui === g.state)
      // Merged tasks of earlier runs are history: one line, never counted.
      const cut = g.state === 'merged' ? Math.max(0, list.length - MERGED_SHOWN) : 0
      if (cut) list = list.slice(-MERGED_SHOWN)
      const hidden = g.state === 'merged' ? cut + (b.tasks.length - d.tasks.length) : 0
      if (!list.length && !hidden) continue
      parts.push(
        <Box key={`group-${g.state}`} flexDirection="column">
          <Text size="caption" weight="semibold" color="inactive">{g.name}</Text>
          {list.map(t => paneRow(ui, t, d, acts))}
          {hidden ? <Text size="footnote" color="inactive">and {plural(hidden, 'earlier task')}</Text> : null}
        </Box>,
      )
    }
  }
  if (d.flash) parts.push(<Text dimColor size="footnote">{d.flash}</Text>)
  if (d.error) parts.push(<Text color="error" size="footnote">{MARK.failed} {d.error}</Text>)
  return <Box flexDirection="column" gap="sm">{parts}</Box>
}

function paneRow(ui: Ui, t: Task, d: PaneData, acts: PaneActs): RenderElement {
  const { Box, Text, Button, Input } = ui
  const canAct = d.role === 'owner'
  const isLive = t.ui === 'asking' || t.ui === 'building'
  const detail =
    t.ui === 'asking' ? (
      <Text size="footnote" color="warning" wrap="wrap">{t.openQuestion?.forUser ? 'Waiting for your answer in the chat.' : `Opus is answering: ${t.openQuestion?.question ?? ''}`}</Text>
    ) : t.ui === 'building' ? (
      <Text size="footnote" color="inactive" wrap="truncate-end">{[fmtMin(t.minutes), fmtCost(t.cost), (t.lastStep || t.progress || 'starting').replace(/\s+/g, ' ')].join(' · ')}</Text>
    ) : t.ui === 'review' ? (
      <Text size="footnote" color="inactive">Opus is reviewing</Text>
    ) : t.ui === 'failed' ? (
      <Text size="footnote" color="inactive" wrap="truncate-end">{stepLine(t)}</Text>
    ) : null
  return (
    <Box key={`task-${t.id}`} flexDirection="column" paddingY="xs">
      <Box flexDirection="row" gap="sm">
        <Text color={HUE[t.ui]} bold>{MARK[t.ui]}</Text>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text wrap="truncate-end" color={t.ui === 'merged' ? 'subtle' : t.ui === 'queued' ? 'inactive' : 'text'}>{t.title}</Text>
        </Box>
      </Box>
      {detail}
      {canAct && (isLive || t.ui === 'failed') ? (
        <Box flexDirection="row" gap="sm">
          {isLive ? <Button key={`stop-${t.id}`} label="Stop" onPress={() => acts.stop(t.id)} /> : null}
          {isLive ? <Button key={`note-${t.id}`} label="Note" onPress={() => acts.note(t.id)} /> : null}
          <Button key={`open-${t.id}`} label="Open" onPress={() => acts.open(t.id)} />
        </Box>
      ) : null}
      {canAct && d.noteFor === t.id ? (
        <Input key={`note-in-${t.id}`} label="Note" placeholder="A note for this builder" submitLabel="send" autoFocus onSubmit={v => acts.sendNote(t.id, v)} />
      ) : null}
    </Box>
  )
}

/** The minimized pane: a plan progress bar and counts. */
export function widget(ui: Ui, b: Board | null, run: Task[], role: PaneData['role']): RenderElement {
  const { Box, Text, Progress } = ui
  if (!b) return <Text dimColor>{role === 'off' ? 'Foreman is off' : 'Foreman: reading the board…'}</Text>
  const c = countBy(run)
  const plan = planCounts(b.plan)
  const bar = plan.total
    ? { value: plan.done, max: plan.total, text: `${plan.done} of ${plan.total} steps` }
    : { value: c.merged, max: Math.max(1, run.length), text: `${c.merged} of ${run.length} merged` }
  return (
    <Box flexDirection="column" gap="xs">
      <Progress label={b.projectName || 'Plan'} value={bar.value} max={bar.max} valueText={bar.text} color="success" />
      <Box flexDirection="row" gap="sm" flexWrap="wrap">
        <Text size="footnote" dimColor><Text color={HUE.asking} bold>{String(c.asking)}</Text> asking</Text>
        <Text size="footnote" dimColor><Text color={HUE.building} bold>{String(c.building)}</Text> building</Text>
        <Text size="footnote" dimColor><Text color={HUE.review} bold>{String(c.review)}</Text> review</Text>
        <Text size="footnote" dimColor>{String(c.merged)}/{String(run.length)} merged</Text>
      </Box>
    </Box>
  )
}
