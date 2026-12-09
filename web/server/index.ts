// Entry point: `node web/server/index.ts`.
//
// Listens on 127.0.0.1 (never a public interface) on PORT, default 4319.
// Also exports createServer so tests (and `foreman web`) can start the same
// server on their own port without spawning a process.
//
// The login item keeps this job alive (KeepAlive true), so anything that takes
// the process down only takes it down for a moment. That makes the reason the
// only evidence left, and this file writes it: a signal, an uncaught exception
// and an unhandled rejection each get one timestamped line in
// ~/.foreman/web.log before the process goes away.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "./http.ts";
import type { ServerHandle } from "./http.ts";

export { createServer };
export type { ServerHandle, ServerOptions } from "./http.ts";

const DEFAULT_PORT = 4319;

// ── the shutdown log ──

const LOG_NAME = "web.log";

type Writer = (line: string) => void;

/** Where the server's start and shutdown lines go. Tests inject a writer. */
export interface ShutdownLogOptions {
  /** One line per call, no trailing newline. The default appends to the log file. */
  write?: Writer;
  /** The clock, so a test can pin the timestamp. */
  now?: () => Date;
  /** The file the default writer appends to. */
  logFile?: string;
  /** Who sent a signal, when the platform lets Node see it. */
  sender?: (signal: string) => string | null;
}

export interface ShutdownLog {
  /** The file the lines go to. */
  readonly file: string;
  /** The server's start line, stamped. */
  started(url: string): void;
  /** A signal: the signal name and, if it can be known, who sent it. */
  stopping(signal: string): void;
  /** A crash: the message and the stack. The caller exits non-zero. */
  crash(kind: string, error: unknown): void;
}

function webLogFile(home: string = os.homedir()): string {
  return path.join(home, ".foreman", LOG_NAME);
}

// Append one line. Best effort: a dashboard that cannot write its log still has
// to serve, so a failed write is not fatal.
function appendToLog(file: string, line: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    /* the log is best effort */
  }
}

function defaultWriter(file: string): Writer {
  return (line: string): void => {
    appendToLog(file, line);
    // Under the login item stdout and stderr already append to this same file,
    // so printing again would duplicate the line. On a terminal it is the only
    // way to see it, and that is where a developer runs this file by hand.
    if (process.stderr.isTTY) console.error(line);
  };
}

// `ps -o command=` for a pid, or "" when it is gone or ps says nothing.
function commandOf(pid: number): string {
  try {
    const result = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1_000,
    });
    if (result.status !== 0) return "";
    const first = String(result.stdout ?? "").trim().split(/\r?\n/)[0];
    return first ?? "";
  } catch {
    return "";
  }
}

// Node hands a signal listener the signal name and nothing else: sigaction's
// handler gets no sender, and macOS has no unprivileged way to ask who sent it.
// So the answer is "sender unknown", with the parent named because that is the
// one process we can see: launchd runs src/web.js, which forwards the signal
// here, and a manual `kill` usually comes from a shell above that.
function senderOf(): string {
  const command = commandOf(process.ppid);
  return command
    ? `sender unknown (Node does not report it; parent pid ${String(process.ppid)}: ${command})`
    : "sender unknown (Node does not report it)";
}

function detailOf(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

export function createShutdownLog(options: ShutdownLogOptions = {}): ShutdownLog {
  const file = options.logFile ?? webLogFile();
  const write = options.write ?? defaultWriter(file);
  const now = options.now ?? ((): Date => new Date());
  const sender = options.sender ?? senderOf;
  const line = (message: string): void => {
    write(`${now().toISOString()} foreman web server: ${message}`);
  };

  return {
    file,
    started(url: string): void {
      line(`listening on ${url}`);
    },
    stopping(signal: string): void {
      line(`shutting down on ${signal}: ${sender(signal) ?? "sender unknown"}`);
    },
    crash(kind: string, error: unknown): void {
      line(`${kind}: ${detailOf(error)}`);
    },
  };
}

// ── the server ──

function portFromEnv(): number {
  const raw = process.env.PORT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid PORT "${raw}"`);
  return port;
}

async function main(): Promise<void> {
  const log = createShutdownLog();
  let server: ServerHandle | null = null;
  let stopping = false;

  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.stopping(signal);
    if (server === null) {
      process.exit(0);
      return;
    }
    void server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  // Installed before the listen, so a stop in the first moments is still logged:
  // launchd starting the job and stopping it half a second later is exactly the
  // case that used to leave no trace at all.
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("uncaughtException", (error: unknown) => {
    log.crash("uncaught exception", error);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    log.crash("unhandled rejection", reason);
    process.exit(1);
  });

  server = await createServer({ port: portFromEnv() });
  log.started(server.url);
}

// Only listen when this file is the program; importing it just gets createServer.
const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error: unknown) => {
    createShutdownLog().crash("failed to start", error);
    process.exit(1);
  });
}
