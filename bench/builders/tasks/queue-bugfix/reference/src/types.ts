/**
 * Shared types for taskq.
 *
 * A task moves through these states:
 *
 *   pending ──> running ──> done
 *      ^           │
 *      │           ├──> retry_wait ──> pending   (attempt failed, attempts left)
 *      │           └──> failed                   (attempt failed, no attempts left)
 *      │
 *   any non-terminal state ──> cancelled         (cancel(id))
 *   pending ──> failed                           (a dependency failed or was cancelled)
 */

export type TaskState =
  | "pending"
  | "running"
  | "retry_wait"
  | "done"
  | "failed"
  | "cancelled";

export const TASK_STATES: readonly TaskState[] = [
  "pending",
  "running",
  "retry_wait",
  "done",
  "failed",
  "cancelled",
];

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  "done",
  "failed",
  "cancelled",
]);

export function isTerminal(state: TaskState): boolean {
  return TERMINAL_STATES.has(state);
}

/** What callers pass to `add()` / `addMany()`. */
export interface TaskSpec<P = unknown> {
  /** Unique, non-empty id. */
  id: string;
  /** Ids of tasks that must finish successfully before this one may run. */
  deps?: readonly string[];
  /** Files this task needs exclusive access to while it runs. */
  files?: readonly string[];
  /** Opaque data handed to the handler. Must be JSON-serialisable if you persist the queue. */
  payload?: P;
  /** Overrides the queue's `retry.maxAttempts` for this task. */
  maxAttempts?: number;
  /**
   * Integer, default 0. Among tasks that can start, higher priority starts
   * first; equal priorities start in creation order.
   */
  priority?: number;
}

/** The queue's view of a task. `get()` and `list()` return copies. */
export interface TaskRecord<P = unknown> {
  id: string;
  /** Creation order, starting at 1. Never reused. */
  seq: number;
  deps: string[];
  /** Normalised claim paths (see `normalizeClaimPath`). */
  files: string[];
  payload: P | undefined;
  /** Integer; higher starts first. Default 0. */
  priority: number;
  state: TaskState;
  /** Number of attempts started so far. */
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  updatedAt: number;
  /** Clock time of the next attempt while in `retry_wait`, otherwise null. */
  nextRunAt: number | null;
  /** Value the handler resolved with (state `done`). */
  result?: unknown;
  /** Message of the last error, or why the task failed without running. */
  error: string | null;
}

export interface RetryPolicy {
  /** Total attempts, including the first one. */
  maxAttempts: number;
  /** Delay before the first retry, in ms. */
  baseMs: number;
  /** Multiplier applied for every further retry. */
  factor: number;
  /** Upper bound for any single delay, in ms. */
  maxMs: number;
}

export const DEFAULT_RETRY: Readonly<RetryPolicy> = Object.freeze({
  maxAttempts: 3,
  baseMs: 100,
  factor: 2,
  maxMs: 30_000,
});

export interface AttemptContext {
  /** 1 for the first attempt, 2 for the first retry, ... */
  attempt: number;
  /** Aborted when the task is cancelled while this attempt runs. */
  signal: AbortSignal;
}

export type Handler<P> = (
  task: Readonly<TaskRecord<P>>,
  ctx: AttemptContext,
) => unknown;

export interface StateChange {
  id: string;
  /** null when the task was just added. */
  from: TaskState | null;
  to: TaskState;
}

export interface RetryScheduled {
  id: string;
  /** The attempt that just failed. */
  attempt: number;
  delayMs: number;
  error: string;
}

export interface QueueEvents {
  state: StateChange;
  retry: RetryScheduled;
  error: Error;
}

export interface Snapshot<P = unknown> {
  version: 1;
  savedAt: number;
  /** Last seq handed out, so new tasks keep counting after a reload. */
  seq: number;
  tasks: TaskRecord<P>[];
}

export type TaskqErrorCode =
  | "INVALID_SPEC"
  | "DUPLICATE_ID"
  | "UNKNOWN_DEP"
  | "CYCLE"
  | "BAD_SNAPSHOT"
  | "NO_PATH"
  | "CANCELLED";

export class TaskqError extends Error {
  readonly code: TaskqErrorCode;

  constructor(code: TaskqErrorCode, message: string) {
    super(message);
    this.name = "TaskqError";
    this.code = code;
  }
}
