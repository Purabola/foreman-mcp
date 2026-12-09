import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "../src/clock.js";
import { TaskQueue, type QueueOptions } from "../src/queue.js";
import type { StateChange, TaskRecord } from "../src/types.js";

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export type Payload = { fail?: number; value?: unknown };

/**
 * A queue on a ManualClock whose handler records the order of attempts.
 * A task with payload { fail: n } fails its first n attempts.
 */
export function makeQueue(options: Partial<QueueOptions<Payload>> = {}) {
  const clock = new ManualClock(1_000);
  const ran: string[] = [];
  const events: StateChange[] = [];
  const queue = new TaskQueue<Payload>({
    clock,
    retry: { baseMs: 100, factor: 2, maxMs: 1_000 },
    handler: async (task: Readonly<TaskRecord<Payload>>, ctx) => {
      ran.push(task.id);
      const failures = task.payload?.fail ?? 0;
      if (ctx.attempt <= failures) throw new Error(`${task.id} failed attempt ${ctx.attempt}`);
      return task.payload?.value ?? task.id;
    },
    ...options,
  });
  queue.on("state", (change) => events.push(change));
  return { queue, clock, ran, events };
}

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "taskq-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
