// Git for the dashboard, always bounded.
//
// macOS privacy protection can make a child process hang forever when it first
// touches ~/Documents, ~/Desktop or ~/Downloads: git waits while the system
// shows its prompt, and a server that awaits it never gets to listen. So every
// call here has a timeout, the child is killed at the deadline (SIGKILL, because
// a blocked git cannot be asked to leave), and a refusal inside one of those
// folders is logged once, with the fix, instead of vanishing.
//
// Reads use execFile, so no code path waits on git without yielding; gitSync
// stays for the one place that needs a finished value before it can do anything
// else (adding a project: init, first commit), with the same deadline and kill.
import { execFile, execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const GIT_TIMEOUT_MS = 5_000;
export const GIT_MAX = 64 << 20;

export interface GitResult {
  status: number; // exit status; -1 when it never ran or was killed
  stdout: string;
  stderr: string;
  timedOut: boolean; // the deadline passed and the child was killed
  errorCode?: string; // spawn error, e.g. ENOENT, EPERM, EACCES, ETIMEDOUT
}

export interface GitOptions extends BlockedOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

interface FailedCall {
  code?: string | number | null;
  status?: number | null;
  signal?: string | null;
  killed?: boolean;
}

// The folders macOS guards until the user allows the app in System Settings.
export const PROTECTED_FOLDERS = ["Documents", "Desktop", "Downloads"] as const;

/** The protected folder that holds `dir`, or null when the folder is not one. */
export function protectedFolder(dir: string, home: string = os.homedir()): string | null {
  const target = path.resolve(dir);
  for (const name of PROTECTED_FOLDERS) {
    const folder = path.join(path.resolve(home), name);
    if (target === folder || target.startsWith(folder + path.sep)) return folder;
  }
  return null;
}

/** The one line to print when macOS refused a path. */
export function blockedAccessMessage(dir: string, nodePath: string): string {
  return `foreman web: macOS blocked access to ${dir}. Allow it in System Settings > Privacy & Security > Files and Folders (or Full Disk Access) for ${nodePath}.`;
}

/** A failed git call that a privacy refusal (or its hang) explains. */
export function looksBlocked(result: GitResult, dir: string, home: string = os.homedir()): boolean {
  if (protectedFolder(dir, home) === null) return false;
  if (result.timedOut) return true;
  if (result.errorCode === "EPERM" || result.errorCode === "EACCES") return true;
  return /operation not permitted/i.test(result.stderr);
}

export interface BlockedOptions {
  home?: string;
  nodePath?: string;
  log?: (line: string) => void;
  /** The folders already reported; tests pass their own. */
  noted?: Set<string>;
}

const notedFolders = new Set<string>();

/**
 * Log the refusal for one folder, once: a blocked project would otherwise spam
 * a line on every refresh. Returns the line when it was printed, else null.
 */
export function noteBlockedAccess(dir: string, options: BlockedOptions = {}): string | null {
  const home = options.home ?? os.homedir();
  const folder = protectedFolder(dir, home);
  if (folder === null) return null;
  const noted = options.noted ?? notedFolders;
  if (noted.has(folder)) return null;
  noted.add(folder);
  const line = blockedAccessMessage(path.resolve(dir), options.nodePath ?? process.execPath);
  (options.log ?? ((text: string) => console.error(text)))(line);
  return line;
}

function gitEnv(extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  // GIT_OPTIONAL_LOCKS=0 stops a read from refreshing and locking the index, so
  // a dashboard refresh never writes inside a builder's worktree. It never
  // suppresses a write the command was asked to make (add, commit).
  return { ...process.env, ...extra, GIT_OPTIONAL_LOCKS: "0" };
}

function failed(error: unknown, stdout: unknown, stderr: unknown): GitResult {
  const failure = (typeof error === "object" && error !== null ? error : {}) as FailedCall;
  const status =
    typeof failure.status === "number"
      ? failure.status
      : typeof failure.code === "number"
        ? failure.code
        : -1;
  const result: GitResult = {
    status,
    stdout: stdout === undefined || stdout === null ? "" : String(stdout),
    stderr: stderr === undefined || stderr === null ? "" : String(stderr),
    timedOut: failure.code === "ETIMEDOUT" || failure.killed === true,
  };
  if (typeof failure.code === "string") result.errorCode = failure.code;
  return result;
}

function report(result: GitResult, cwd: string, options: BlockedOptions): GitResult {
  if (looksBlocked(result, cwd, options.home)) noteBlockedAccess(cwd, options);
  return result;
}

/** Run git and wait for it, with a deadline the child cannot outlive. */
export function gitSync(cwd: string, args: string[], options: GitOptions = {}): GitResult {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: options.maxBuffer ?? GIT_MAX,
      env: gitEnv(options.env),
    });
    return { status: 0, stdout: String(stdout), stderr: "", timedOut: false };
  } catch (error) {
    const failure = error as { stdout?: string | Buffer; stderr?: string | Buffer };
    return report(failed(error, failure.stdout, failure.stderr), cwd, options);
  }
}

/** Run git without holding the event loop; the child is killed at the deadline. */
export function gitAsync(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: options.maxBuffer ?? GIT_MAX,
        env: gitEnv(options.env),
      },
      (error, stdout, stderr) => {
        if (error) resolve(report(failed(error, stdout, stderr), cwd, options));
        else resolve({ status: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false });
      },
    );
  });
}
