/**
 * A tiny typed event emitter.
 *
 * Unlike node's EventEmitter, a listener that throws does not break the
 * emitter: the exception is re-emitted as an `error` event. An `error` event
 * with no listener becomes a process warning instead of a crash.
 */

type Listener<T> = (payload: T) => void;

export class Emitter<E extends { error: Error }> {
  readonly #listeners = new Map<keyof E, Set<Listener<never>>>();

  /** Adds a listener. Returns a function that removes it again. */
  on<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener as Listener<never>);
    return () => this.off(event, listener);
  }

  /** Adds a listener that removes itself after the first call. */
  once<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void {
    const off = this.on(event, (payload) => {
      off();
      listener(payload);
    });
    return off;
  }

  off<K extends keyof E>(event: K, listener: Listener<E[K]>): void {
    const set = this.#listeners.get(event);
    if (!set) return;
    set.delete(listener as Listener<never>);
    if (set.size === 0) this.#listeners.delete(event);
  }

  listenerCount<K extends keyof E>(event: K): number {
    return this.#listeners.get(event)?.size ?? 0;
  }

  protected emit<K extends keyof E>(event: K, payload: E[K]): void {
    const set = this.#listeners.get(event);
    if (!set || set.size === 0) {
      if (event === "error") {
        const err = payload as unknown as Error;
        process.emitWarning(`taskq: unhandled error event: ${err?.message ?? String(err)}`);
      }
      return;
    }
    // Copy so listeners may add or remove listeners while we iterate.
    for (const listener of [...set]) {
      try {
        (listener as Listener<E[K]>)(payload);
      } catch (err) {
        if (event === "error") {
          process.emitWarning(`taskq: error listener threw: ${String(err)}`);
        } else {
          this.emit("error", toError(err) as E["error"]);
        }
      }
    }
  }
}

export function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : JSON.stringify(value));
}
