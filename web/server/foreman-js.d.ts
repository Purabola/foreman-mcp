// Types for the JavaScript the dashboard server borrows from src/ (the MCP
// server). src/ stays plain JavaScript and is never type-checked itself, so
// the web server declares exactly the exports it uses here.
//
// These are wildcard ambient modules because an ambient `declare module` may
// not name a relative path. The server imports `../../src/core.js` and
// `../../src/ops.js`, both matched below. Keep this file in step with the real
// export names in src/core.js and src/ops.js.

declare module "*/src/core.js" {
  /** The foreman home, `FOREMAN_HOME` or ~/.foreman. Fixed at import time. */
  export const HOME: string;

  /** The OpenCode CLI to run now: FOREMAN_OPENCODE, else the newest desktop install. Empty when absent. */
  export function opencodePath(): string;

  /** Run git in `cwd` with `args` and return its trimmed stdout. Throws on a non-zero exit. */
  export function git(cwd: string, ...args: string[]): string;

  /** 12 hex characters, the first 12 of sha1(project root). */
  export function projectKey(p: string): string;

  /**
   * Why a queued task cannot start yet, or null if it can. Reads only these
   * fields of the task meta, so a partial meta is enough.
   */
  export function blockedBy(meta: {
    id?: string;
    mode?: string;
    files?: unknown;
    project?: string;
    depends_on?: unknown;
  }): string | null;

  /** Commit everything in the task's worktree. No-op when the task has no branch. */
  export function commitWorktree(id: string): void;
}

declare module "*/src/ops.js" {
  /** Store an answer to a builder's question and log it. */
  export function answer(opts: {
    task: string;
    questionId: string;
    text: string;
    by: string;
  }): Promise<string>;

  /** One "message" action: a note while the task runs, a reply otherwise. */
  export function message(opts: { task: string; text: string; by: string }): Promise<string>;

  /** Merge one or more finished build tasks, optionally running a test command after each. */
  export function merge(opts: {
    taskIds: string[];
    squash?: boolean;
    testCmd?: string;
    by: string;
  }): Promise<string>;

  /** Discard a task and release its claims. */
  export function discard(opts: { task: string; by: string }): Promise<string>;

  /** Stop a task's process. */
  export function stop(opts: { task: string; by: string }): Promise<string>;
}
