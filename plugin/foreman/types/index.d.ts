// The foreman plugin's state contract. Board, Task and Plan follow the
// `{"type":"board"}` line of src/watch.js (docs/plugin-design.md, "Interfaces").

export type UiState = 'asking' | 'building' | 'review' | 'merged' | 'queued' | 'failed'

export type PlanStep = { id: string; title: string; status: string; note?: string }
export type Plan = { goal: string; steps: PlanStep[] }

export type OpenQuestion = {
  qid: string
  question: string
  options: string[]
  my_default: string
  forUser: boolean
  context: string | null
  choices?: string[]
}

export type Task = {
  id: string
  title: string
  state: string
  kind: string
  mode: string
  plan_step: string | null
  depends_on: string[]
  startedAt: string | null
  endedAt: string | null
  minutes: number
  cost: number
  progress: string
  lastStep: string
  ui: UiState
  openQuestion: OpenQuestion | null
  stalled: boolean
  mergeCommit: string | null
}

export type Totals = Record<UiState, number> & { cost: number }

export type Board = {
  type: 'board'
  project: string
  projectName: string
  plan: Plan | null
  tasks: Task[]
  totals: Totals
  /** aliases: earlier ids of the owner's Claude Code process (before /clear). */
  owner: { session: string; at: string; aliases?: string[] } | null
}

/** off: foreman mode is off. owner: this session runs foreman. peer: another session owns the project. */
export type Role = 'off' | 'owner' | 'peer'
/**
 * aliases: the ids this Claude Code process had before /clear or a resume. Its MCP server
 * may still stamp tasks with one of them, so the claim and the watcher cover them all.
 * displaced: this session owned the project until another one took it. It still gets wakes
 * for its own tasks, and owns the project again when the other session leaves.
 */
export type Mode = { role: Role; cwd: string; session: string; since: number; aliases?: string[]; displaced?: boolean }

/** One chat card: the tasks one delegate or delegate_batch call made. */
export type Batch = {
  id: string
  tool: string
  taskIds: string[]
  /** Task ids on the board before the call, while the new ids are still unknown. */
  known: string[] | null
  at: number
}

/** One product question card in the chat. */
export type QuestionCard = {
  id: string
  task: string
  qid: string
  title: string
  question: string
  context: string
  choices: string[]
  /** What the user sent, once sent. */
  answer: string | null
  /** The question closed without the user (Opus answered, or the builder stopped). */
  isClosed: boolean
  error: string | null
  /** True while the answer goes out: a second press is ignored. */
  sending?: boolean
  /** When the card's own notification went out (clock ms). */
  notifiedAt?: number
  /** When the 'Opus stopped' notification went out for it, once per question. */
  stoppedAt?: number | null
}

export type EditWarning = { id: string; path: string }

/**
 * seen: a board arrived since activation. last: the plan was finished at the last board.
 * done: the plan finished while this session watched (not a plan that was already finished).
 */
export type Finish = { seen: boolean; last: boolean; done: boolean }

declare module 'claude-code' {
  interface PluginState {
    foreman: {
      mode: Shaped<Mode>
      board: Shaped<Board | null>
      batches: Shaped<Batch[]>
      questions: Shaped<QuestionCard[]>
      edits: Shaped<EditWarning[]>
      pending: Shaped<string[]>
      finish: Shaped<Finish>
      noteFor: string | null
      /** Typed answers not sent yet, by card id. */
      drafts: Shaped<Record<string, string>>
      flash: string | null
      error: string | null
      /** Session ids this Claude Code process had before /clear or a resume, oldest first. */
      pastIds: Shaped<string[]>
    }
  }
}
