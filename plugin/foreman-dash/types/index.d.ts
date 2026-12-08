export type Tab = 'dashboard' | 'plan' | 'builders' | 'diffs' | 'talk' | 'usage'
export type Usage = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number }
export type TaskRow = {
  id: string; title: string; state: string; mode: string; progress: string; waiting: string
  files: string[]; depends_on: string[]; plan_step: string | null; created: string; started: string | null
  lastAt: string | null; steps: number; usage: Usage; openQuestion: string | null; questions: number; session: string
  stalled?: boolean; worktree?: string | null
}
export type PlanStep = { id: string; title: string; status: string; note?: string }
export type Plan = { goal: string; steps: PlanStep[]; updated: string } | null
export type TalkLine = { t: string; from: string; to: string; kind: string; text: string }
export type Board = {
  project: string | null; plan: Plan; tasks: TaskRow[]
  usage: { project: Usage; today: Usage; month: Usage }; talk: TalkLine[]; maxParallel: number; at: string
}
export type Step = { t: string | null; kind: string; tool?: string; status?: string; text: string; output?: string }
export type Question = { id: string; question: string; options: string[]; my_default: string; t: string; answer: string | null }
export type Detail = {
  meta: { id: string; title: string; state: string; mode: string; files: string[]; test_cmd?: string; branch: string | null; created: string; started?: string; progress?: string; waiting?: string; session: string }
  spec: string; steps: Step[]; usage: Usage; questions: Question[]; done: { summary: string; risks: string } | null; diffstat: string
}

declare module 'claude-code' {
  interface PluginState {
    'foreman-dash': {
      isOn: boolean
      tab: Tab
      selected: string | null
      board: Board | null
      detail: Detail | null
      diffTask: string | null
      diff: { task: string; text: string; cut: boolean } | null
      error: string | null
    }
  }
}
