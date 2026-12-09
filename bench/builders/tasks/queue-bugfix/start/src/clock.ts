/**
 * Time source used by the queue. Production code uses `systemClock`; tests
 * inject a `ManualClock` and move time forward explicitly.
 */

export type TimerHandle = unknown;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, ms)),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

interface ManualTimer {
  id: number;
  due: number;
  fn: () => void;
}

/**
 * A clock that only moves when you call `advance()` or `set()`.
 *
 * Timers fire synchronously inside `advance()`, in order of their due time
 * (ties in the order they were created). A timer created by another timer's
 * callback fires in the same `advance()` call if it falls inside the window.
 */
export class ManualClock implements Clock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, ManualTimer>();

  constructor(start = 0) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, { id, due: this.#now + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    if (typeof handle === "number") this.#timers.delete(handle);
  }

  /** Moves time forward by `ms`, firing every timer that falls due. Returns how many fired. */
  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`advance() needs a non-negative number of ms, got ${ms}`);
    }
    return this.set(this.#now + ms);
  }

  /** Moves time forward to an absolute value. Time never goes backwards. */
  set(time: number): number {
    if (time < this.#now) {
      throw new RangeError(`ManualClock cannot go back from ${this.#now} to ${time}`);
    }
    let fired = 0;
    for (;;) {
      const next = this.#earliestDue(time);
      if (!next) break;
      this.#timers.delete(next.id);
      this.#now = next.due;
      fired++;
      next.fn();
    }
    this.#now = time;
    return fired;
  }

  /** Number of timers that have not fired or been cleared. */
  pendingTimers(): number {
    return this.#timers.size;
  }

  /** Due time of the next timer, or null if there is none. */
  nextTimerAt(): number | null {
    const next = this.#earliestDue(Infinity);
    return next ? next.due : null;
  }

  #earliestDue(limit: number): ManualTimer | undefined {
    let best: ManualTimer | undefined;
    for (const timer of this.#timers.values()) {
      if (timer.due > limit) continue;
      if (!best || timer.due < best.due || (timer.due === best.due && timer.id < best.id)) {
        best = timer;
      }
    }
    return best;
  }
}
