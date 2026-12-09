import { posix } from "node:path";
import { TaskqError } from "./types.js";

/**
 * Turns a claim path into its canonical form so that "./src/a.ts",
 * "src//a.ts" and "src\\a.ts" all name the same file.
 */
export function normalizeClaimPath(path: string): string {
  if (typeof path !== "string" || path.trim() === "") {
    throw new TaskqError("INVALID_SPEC", `claim path must be a non-empty string, got ${JSON.stringify(path)}`);
  }
  let p = posix.normalize(path.replace(/\\/g, "/"));
  while (p.startsWith("./")) p = p.slice(2);
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (p === "." || p === "") {
    throw new TaskqError("INVALID_SPEC", `claim path ${JSON.stringify(path)} does not name a file`);
  }
  return p;
}

/**
 * Who holds which file. A task acquires all of its files at once or none of
 * them; acquiring files you already hold is a no-op.
 */
export class ClaimTable {
  readonly #byFile = new Map<string, string>();
  readonly #byTask = new Map<string, Set<string>>();

  /** Files in `files` that are held by a task other than `taskId`. */
  conflicts(taskId: string, files: readonly string[]): string[] {
    const out: string[] = [];
    for (const file of files) {
      const holder = this.#byFile.get(file);
      if (holder !== undefined && holder !== taskId) out.push(file);
    }
    return out;
  }

  /** Acquires every file for `taskId`, or nothing if any file is taken. */
  tryAcquire(taskId: string, files: readonly string[]): boolean {
    if (this.conflicts(taskId, files).length > 0) return false;
    let held = this.#byTask.get(taskId);
    for (const file of files) {
      this.#byFile.set(file, taskId);
      if (!held) {
        held = new Set();
        this.#byTask.set(taskId, held);
      }
      held.add(file);
    }
    return true;
  }

  /** Releases everything `taskId` holds. Returns the released files. */
  release(taskId: string): string[] {
    const held = this.#byTask.get(taskId);
    if (!held) return [];
    this.#byTask.delete(taskId);
    for (const file of held) {
      if (this.#byFile.get(file) === taskId) this.#byFile.delete(file);
    }
    return [...held];
  }

  holder(file: string): string | undefined {
    return this.#byFile.get(file);
  }

  heldBy(taskId: string): string[] {
    return [...(this.#byTask.get(taskId) ?? [])];
  }

  /** Number of files currently held. */
  get size(): number {
    return this.#byFile.size;
  }

  clear(): void {
    this.#byFile.clear();
    this.#byTask.clear();
  }
}
