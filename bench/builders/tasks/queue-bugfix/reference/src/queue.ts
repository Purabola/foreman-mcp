import { backoffDelay, normalizeRetry } from "./backoff.js";
import { ClaimTable, normalizeClaimPath } from "./claims.js";
import { type Clock, systemClock, type TimerHandle } from "./clock.js";
import { Emitter, toError } from "./emitter.js";
import { blockingDependency, depsSatisfied, type Lookup, validateNewTasks } from "./graph.js";
import { encodeSnapshot, readSnapshot, writeJsonAtomic } from "./store.js";
import {
  type Handler,
  isTerminal,
  type QueueEvents,
  type RetryPolicy,
  type Snapshot,
  TASK_STATES,
  type TaskRecord,
  type TaskSpec,
  type TaskState,
  TaskqError,
} from "./types.js";

export interface QueueOptions<P> {
  /** Runs one attempt of a task. Throw (or reject) to fail the attempt. */
  handler: Handler<P>;
  /** Most tasks running at the same time. Default 1. */
  concurrency?: number;
  /** Retry policy; missing fields use DEFAULT_RETRY. */
  retry?: Partial<RetryPolicy>;
  /** Time source. Default `systemClock`. */
  clock?: Clock;
  /** If set, the queue saves itself to this file after every change. */
  persistPath?: string;
}

export type QueueStats = Record<TaskState, number> & { total: number };

interface RunningSlot {
  attempt: number;
  controller: AbortController;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/**
 * A task queue with dependencies, exclusive file claims, a concurrency limit
 * and retries with exponential backoff.
 *
 * Nothing runs until `start()` is called.
 */
export class TaskQueue<P = unknown> extends Emitter<QueueEvents> {
  readonly #handler: Handler<P>;
  readonly #concurrency: number;
  readonly #retry: RetryPolicy;
  readonly #clock: Clock;
  readonly #persistPath: string | null;

  /** All tasks, in creation (seq) order. */
  readonly #tasks = new Map<string, TaskRecord<P>>();
  readonly #claims = new ClaimTable();
  readonly #running = new Map<string, RunningSlot>();
  readonly #retryTimers = new Map<string, TimerHandle>();
  readonly #lookup: Lookup = (id) => this.#tasks.get(id);

  #seq = 0;
  #started = false;
  #pumping = false;
  #idleWaiters: Array<() => void> = [];
  /** Tail of the save chain: saves run one at a time, in call order. */
  #saveChain: Promise<void> = Promise.resolve();
  #drainWaiters: Array<() => void> = [];

  constructor(options: QueueOptions<P>) {
    super();
    if (typeof options?.handler !== "function") {
      throw new TaskqError("INVALID_SPEC", "options.handler must be a function");
    }
    const concurrency = options.concurrency ?? 1;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new TaskqError("INVALID_SPEC", `concurrency must be an integer >= 1, got ${concurrency}`);
    }
    this.#handler = options.handler;
    this.#concurrency = concurrency;
    this.#retry = normalizeRetry(options.retry);
    this.#clock = options.clock ?? systemClock;
    this.#persistPath = options.persistPath ?? null;
  }

  get concurrency(): number {
    return this.#concurrency;
  }

  get started(): boolean {
    return this.#started;
  }

  // ---------------------------------------------------------------- adding

  /** Adds one task. See `addMany`. */
  add(spec: TaskSpec<P>): TaskRecord<P> {
    return this.addMany([spec])[0]!;
  }

  /**
   * Adds several tasks at once. Tasks in the batch may depend on each other
   * in any order. The whole batch is rejected if any spec is invalid, an id
   * is taken, a dependency is unknown, or the batch contains a cycle.
   */
  addMany(specs: readonly TaskSpec<P>[]): TaskRecord<P>[] {
    if (!Array.isArray(specs)) {
      throw new TaskqError("INVALID_SPEC", "addMany() needs an array of task specs");
    }
    const normalized = specs.map((spec) => this.#normalizeSpec(spec));
    validateNewTasks(this.#tasks, normalized);

    const now = this.#clock.now();
    const created: TaskRecord<P>[] = [];
    for (const spec of normalized) {
      const record: TaskRecord<P> = {
        id: spec.id,
        seq: ++this.#seq,
        deps: spec.deps,
        files: spec.files,
        payload: spec.payload,
        priority: spec.priority,
        state: "pending",
        attempts: 0,
        maxAttempts: spec.maxAttempts,
        createdAt: now,
        updatedAt: now,
        nextRunAt: null,
        error: null,
      };
      this.#tasks.set(record.id, record);
      created.push(record);
    }
    for (const record of created) {
      this.emit("state", { id: record.id, from: null, to: "pending" });
    }
    this.#autosave();
    this.#pump();
    return created.map(copyRecord);
  }

  #normalizeSpec(spec: TaskSpec<P>) {
    if (typeof spec !== "object" || spec === null) {
      throw new TaskqError("INVALID_SPEC", "task spec must be an object");
    }
    if (typeof spec.id !== "string" || spec.id.trim() === "") {
      throw new TaskqError("INVALID_SPEC", `task id must be a non-empty string, got ${JSON.stringify(spec.id)}`);
    }
    const deps = spec.deps ?? [];
    if (!Array.isArray(deps) || !deps.every((d) => typeof d === "string")) {
      throw new TaskqError("INVALID_SPEC", `task "${spec.id}": deps must be an array of ids`);
    }
    const files = spec.files ?? [];
    if (!Array.isArray(files)) {
      throw new TaskqError("INVALID_SPEC", `task "${spec.id}": files must be an array of paths`);
    }
    const maxAttempts = spec.maxAttempts ?? this.#retry.maxAttempts;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new TaskqError("INVALID_SPEC", `task "${spec.id}": maxAttempts must be an integer >= 1`);
    }
    const priority = spec.priority ?? 0;
    if (typeof priority !== "number" || !Number.isInteger(priority)) {
      throw new TaskqError("INVALID_SPEC", `task "${spec.id}": priority must be an integer, got ${JSON.stringify(priority)}`);
    }
    return {
      id: spec.id,
      priority,
      deps: [...new Set(deps)],
      files: [...new Set(files.map(normalizeClaimPath))],
      payload: spec.payload,
      maxAttempts,
    };
  }

  // --------------------------------------------------------------- reading

  /** A copy of the task, or undefined. */
  get(id: string): TaskRecord<P> | undefined {
    const record = this.#tasks.get(id);
    return record ? copyRecord(record) : undefined;
  }

  /** Copies of all tasks in creation order, optionally only some states. */
  list(filter: { state?: TaskState | readonly TaskState[] } = {}): TaskRecord<P>[] {
    const wanted =
      filter.state === undefined ? null : new Set(Array.isArray(filter.state) ? filter.state : [filter.state]);
    const out: TaskRecord<P>[] = [];
    for (const record of this.#tasks.values()) {
      if (!wanted || wanted.has(record.state)) out.push(copyRecord(record));
    }
    return out;
  }

  stats(): QueueStats {
    const stats = Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as QueueStats;
    stats.total = 0;
    for (const record of this.#tasks.values()) {
      stats[record.state]++;
      stats.total++;
    }
    return stats;
  }

  /** Id of the running task that holds `file`, or undefined. */
  claimHolder(file: string): string | undefined {
    return this.#claims.holder(normalizeClaimPath(file));
  }

  // ------------------------------------------------------------- lifecycle

  /** Starts dispatching tasks. Calling it twice is harmless. */
  start(): void {
    this.#started = true;
    this.#pump();
  }

  /** Stops dispatching new attempts. Running attempts finish normally. */
  stop(): void {
    this.#started = false;
  }

  /**
   * Cancels a task that has not finished. A running attempt is aborted
   * (its signal fires), its slot is freed at once, and whatever the handler
   * later returns is ignored. Returns false if the task is unknown or has
   * already finished.
   */
  cancel(id: string): boolean {
    const record = this.#tasks.get(id);
    if (!record || isTerminal(record.state)) return false;

    const timer = this.#retryTimers.get(id);
    if (timer !== undefined) {
      this.#clock.clearTimeout(timer);
      this.#retryTimers.delete(id);
    }
    const slot = this.#running.get(id);
    if (slot) {
      this.#running.delete(id);
      this.#claims.release(id);
      slot.controller.abort(new TaskqError("CANCELLED", `task "${id}" was cancelled`));
    }
    record.nextRunAt = null;
    this.#transition(record, "cancelled");
    this.#pump();
    return true;
  }

  /**
   * Resolves once nothing is running and nothing more can start right now.
   * Tasks waiting for a retry timer do not count as busy.
   */
  whenIdle(): Promise<void> {
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
      this.#pump();
    });
  }

  /** Resolves once every task has reached a terminal state. */
  drain(): Promise<void> {
    return new Promise((resolve) => {
      this.#drainWaiters.push(resolve);
      this.#pump();
    });
  }

  // ------------------------------------------------------------ scheduling

  /** Dispatches every task that can run now and fails tasks that never can. */
  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const record of this.#pendingByPriority()) {
          if (record.state !== "pending") continue;
          if (depsSatisfied(record, this.#lookup)) {
            if (!this.#started || this.#running.size >= this.#concurrency) continue;
            if (!this.#claims.tryAcquire(record.id, record.files)) continue;
            this.#dispatch(record);
            progressed = true;
          } else {
            const blocker = blockingDependency(record, this.#lookup);
            if (blocker) {
              record.error = `dependency ${blocker.id} ${blocker.state}`;
              this.#transition(record, "failed");
              progressed = true;
            }
          }
        }
      }
    } finally {
      this.#pumping = false;
    }
    this.#notifyWaiters();
  }

  /** Pending tasks, highest priority first, ties in creation order. */
  #pendingByPriority(): TaskRecord<P>[] {
    const pending: TaskRecord<P>[] = [];
    for (const record of this.#tasks.values()) {
      if (record.state === "pending") pending.push(record);
    }
    return pending.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
  }

  #dispatch(record: TaskRecord<P>): void {
    const attempt = record.attempts + 1;
    const controller = new AbortController();
    record.attempts = attempt;
    record.nextRunAt = null;
    this.#running.set(record.id, { attempt, controller });
    this.#transition(record, "running");

    const view = copyRecord(record);
    Promise.resolve()
      .then(() => this.#handler(view, { attempt, signal: controller.signal }))
      .then(
        (value) => this.#settle(record.id, controller, { ok: true, value }),
        (error) => this.#settle(record.id, controller, { ok: false, error }),
      );
  }

  #settle(id: string, controller: AbortController, outcome: Outcome): void {
    const record = this.#tasks.get(id);
    const slot = this.#running.get(id);
    // Cancelled (or superseded) while the handler ran: ignore the outcome.
    if (!record || !slot || slot.controller !== controller) return;
    this.#running.delete(id);
    // Claims are held only while an attempt runs; a retry acquires them again.
    this.#claims.release(id);

    if (outcome.ok) {
      record.result = outcome.value;
      record.error = null;
      this.#transition(record, "done");
    } else {
      const message = toError(outcome.error).message;
      record.error = message;
      if (record.attempts < record.maxAttempts) {
        this.#scheduleRetry(record, message);
      } else {
        this.#transition(record, "failed");
      }
    }
    this.#pump();
  }

  #scheduleRetry(record: TaskRecord<P>, message: string): void {
    const delayMs = backoffDelay(record.attempts, this.#retry);
    record.nextRunAt = this.#clock.now() + delayMs;
    this.#transition(record, "retry_wait");
    this.emit("retry", { id: record.id, attempt: record.attempts, delayMs, error: message });

    const handle = this.#clock.setTimeout(() => {
      this.#retryTimers.delete(record.id);
      if (record.state !== "retry_wait") return;
      record.nextRunAt = null;
      this.#transition(record, "pending");
      this.#pump();
    }, delayMs);
    this.#retryTimers.set(record.id, handle);
  }

  #transition(record: TaskRecord<P>, to: TaskState): void {
    const from = record.state;
    record.state = to;
    record.updatedAt = this.#clock.now();
    this.emit("state", { id: record.id, from, to });
    this.#autosave();
  }

  #notifyWaiters(): void {
    if (this.#running.size === 0 && this.#idleWaiters.length > 0) {
      const waiters = this.#idleWaiters;
      this.#idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
    if (this.#drainWaiters.length > 0) {
      for (const record of this.#tasks.values()) {
        if (!isTerminal(record.state)) return;
      }
      const waiters = this.#drainWaiters;
      this.#drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  // ----------------------------------------------------------- persistence

  /** The current state as a plain, JSON-serialisable object. */
  snapshot(): Snapshot<P> {
    return encodeSnapshot(this.#seq, this.#clock.now(), this.list());
  }

  /**
   * Writes the snapshot to `path` (default: `persistPath`) atomically.
   * The snapshot is taken when save() is called; writes run one at a time in
   * call order, so the file always ends up with the latest snapshot.
   */
  save(path: string | undefined = this.#persistPath ?? undefined): Promise<void> {
    if (!path) return Promise.reject(new TaskqError("NO_PATH", "save() needs a path or options.persistPath"));
    const snapshot = this.snapshot();
    const write = this.#saveChain.then(() => writeJsonAtomic(path, snapshot));
    this.#saveChain = write.catch(() => {});
    return write;
  }

  #autosave(): void {
    if (!this.#persistPath) return;
    this.save().catch((err) => this.emit("error", toError(err)));
  }

  /**
   * Creates a queue from a snapshot file written by `save()`. If the file
   * does not exist the queue starts empty. Tasks that were running or
   * waiting for a retry when the snapshot was taken come back as pending,
   * keeping their attempt count. The queue is not started.
   */
  static async load<P = unknown>(path: string, options: QueueOptions<P>): Promise<TaskQueue<P>> {
    const snapshot = await readSnapshot<P>(path);
    const queue = new TaskQueue<P>(options);
    if (snapshot) queue.#restore(snapshot);
    return queue;
  }

  #restore(snapshot: Snapshot<P>): void {
    const tasks = [...snapshot.tasks].sort((a, b) => a.seq - b.seq);
    for (const task of tasks) {
      const record = copyRecord(task);
      if (record.state === "running" || record.state === "retry_wait") {
        record.state = "pending";
        record.nextRunAt = null;
      }
      this.#tasks.set(record.id, record);
    }
    this.#seq = Math.max(snapshot.seq, ...tasks.map((t) => t.seq), 0);
  }
}

function copyRecord<P>(record: TaskRecord<P>): TaskRecord<P> {
  return { ...record, deps: [...record.deps], files: [...record.files] };
}
