/**
 * The client socket server (§12): framing, error codes, reply order, global
 * serialisation of commands, and pushed events with the slow-subscriber rule.
 *
 * Command behaviour lives in the handler map; daemon.ts builds it.
 */

import { createServer as createNetServer } from "node:net";
import type { Socket } from "node:net";
import type {
  ClientError,
  ClientReply,
  ClientRequest,
  CommandContext,
  CommandMap,
  CommandOutcome,
  Event,
} from "./types.js";

/** §12.1: a request line longer than this is E_TOO_LARGE. */
const MAX_LINE_BYTES = 65536;

/** §12.4: a subscriber queues at most this many events before dropping the oldest. */
const MAX_QUEUED_EVENTS = 256;

/** §12.4: only these event types are pushed to subscribers. */
const PUSHED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "phase",
  "mode",
  "topup-start",
  "topup-end",
  "device-error",
  "device-ok",
]);

const NEWLINE = 0x0a;

/** What the daemon keeps of a running server. */
export type ClientServer = {
  /**
   * §12.4: pushes one event to every subscribed connection, in the order events
   * happen, without ever blocking the daemon or another client. The pushed line
   * is the log event with `type` renamed to `event` (keeping the other fields and
   * `t`). Only `phase`, `mode`, `topup-start`, `topup-end`, `device-error` and
   * `device-ok` are pushed; other types are ignored. Each queued connection holds
   * at most 256 events and gets one `{event: "lagged", dropped}` line before the
   * backlog once events were dropped.
   */
  pushEvent(event: Event): void;
  /**
   * Stops listening and closes every connection. Does not unlink the socket file;
   * the daemon removes the one it created (§4.1).
   */
  close(): Promise<void>;
};

/**
 * §12.1–§12.3: listens on `socketPath` (the daemon has already dealt with a
 * stale file, §4.1) and serves clients.
 *
 * - One JSON object per line, `\n`-terminated, trailing `\r` stripped, empty
 *   lines ignored with no reply.
 * - Every other line gets exactly one reply, in request order per connection,
 *   also when several arrive in one write; the `id` is echoed and is `null` when
 *   absent.
 * - `args` absent or null means `{}`; a non-object `args` is `E_BAD_ARGS` with
 *   `field: "args"`; a non-string `cmd` is `E_BAD_ARGS` with `field: "cmd"`; a
 *   line that is not a JSON object is `E_PARSE` with `id: null`, keeping the
 *   connection open; an unknown command is `E_UNKNOWN_CMD`.
 * - A line over 65536 bytes without `\n` replies `E_TOO_LARGE` (`id: null`),
 *   discards the rest and closes that connection.
 * - Commands from all connections are handled one at a time, never two at once
 *   (every handler runs through `serialize`).
 * - At least 64 concurrent connections; no client is ever refused. A client that
 *   disconnects is dropped silently and a failed write is ignored.
 * - `subscribe` (through `CommandContext.subscribe`) turns the connection into a
 *   subscriber: event lines and replies share the socket in the order they
 *   happen, events told apart by `event`.
 */
export async function createServer(options: {
  socketPath: string;
  commands: CommandMap;
}): Promise<ClientServer> {
  const server = new ClientServerImpl(options.socketPath, options.commands);
  await server.listen();
  return server;
}

/**
 * §12.1: runs `task` once nothing else is running — one at a time, in call
 * order. The server sends every command through it; the daemon also wraps its
 * real-time poll timer in it, so a poll and a command never overlap.
 */
export function serialize<T>(task: () => Promise<T> | T): Promise<T> {
  const run = tail.then(task, task);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** The tail of the global command queue; `serialize` chains onto it. */
let tail: Promise<unknown> = Promise.resolve();

/** One queued line for a connection: a reply, or an event (subject to the 256 cap). */
type OutboxItem = { line: string; event: boolean };

/** The server behind `ClientServer`; owns the listener and the connections. */
class ClientServerImpl implements ClientServer {
  readonly commands: CommandMap;
  private readonly socketPath: string;
  private readonly listener: ReturnType<typeof createNetServer>;
  private readonly connections = new Set<ClientConnection>();

  constructor(socketPath: string, commands: CommandMap) {
    this.socketPath = socketPath;
    this.commands = commands;
    this.listener = createNetServer((socket) => {
      const connection = new ClientConnection(socket, this);
      this.connections.add(connection);
    });
  }

  listen(): Promise<void> {
    const listener = this.listener;
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      listener.once("error", onError);
      listener.listen(this.socketPath, () => {
        listener.removeListener("error", onError);
        // A listener error after startup must never crash the daemon.
        listener.on("error", () => {});
        resolve();
      });
    });
  }

  pushEvent(event: Event): void {
    if (!PUSHED_EVENT_TYPES.has(event.type)) return;
    const { type, ...rest } = event;
    let line: string;
    try {
      line = `${JSON.stringify({ event: type, ...rest })}\n`;
    } catch {
      return; // a malformed event must never take the daemon down
    }
    for (const connection of this.connections) connection.pushEventLine(line);
  }

  async close(): Promise<void> {
    for (const connection of this.connections) connection.destroy();
    this.connections.clear();
    await new Promise<void>((resolve) => {
      this.listener.close(() => resolve());
    });
  }

  forget(connection: ClientConnection): void {
    this.connections.delete(connection);
  }

  /** Runs one parsed request through the global queue and answers it. */
  dispatch(connection: ClientConnection, request: ClientRequest): void {
    const handler = this.commands[request.cmd];
    if (handler === undefined) return; // callers check with hasOwnProperty first
    const context: CommandContext = {
      subscribe: () => connection.markSubscribed(),
    };
    serialize(async () => {
      try {
        const outcome = await handler(request, context);
        connection.sendOutcome(request.id, outcome);
      } catch {
        // A handler must never take the daemon down; report a failed command.
        connection.failSafely(request.id);
      }
    }).catch(() => {});
  }
}

/** One accepted client connection and its output queue (§12.1, §12.4). */
class ClientConnection {
  private readonly socket: Socket;
  private readonly server: ClientServerImpl;
  /** Bytes of the current, not yet complete line. */
  private buffer: Buffer = Buffer.alloc(0);
  private outbox: OutboxItem[] = [];
  /** How many of the outbox items are events (the 256 cap counts only these). */
  private queuedEvents = 0;
  /** Events dropped since the last `lagged` line was written. */
  private dropped = 0;
  /** The socket took a write and asked to wait for `drain`. */
  private backpressured = false;
  private subscribed = false;
  /** The connection is being torn down (E_TOO_LARGE or an explicit close). */
  private closed = false;
  /** An oversized line was seen: stop reading and end the socket when flushed. */
  private endWhenFlushed = false;
  /** The current line already overflowed; ignore whatever else arrives. */
  private oversized = false;

  constructor(socket: Socket, server: ClientServerImpl) {
    this.socket = socket;
    this.server = server;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    // §12.1: a failed write or a reset client is ignored, never fatal.
    socket.on("error", () => {});
    socket.on("close", () => {
      this.closed = true;
      this.outbox = [];
      this.queuedEvents = 0;
      this.server.forget(this);
    });
    socket.on("drain", () => {
      this.backpressured = false;
      this.flush();
    });
  }

  // -------------------------------------------------------------------------
  // Incoming bytes: framing (§12.1)
  // -------------------------------------------------------------------------

  private onData(chunk: Buffer): void {
    if (this.closed || this.oversized) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length === 0) return;
      const newline = this.buffer.indexOf(NEWLINE);
      if (newline === -1) {
        if (this.buffer.length >= MAX_LINE_BYTES) this.failTooLarge();
        return;
      }
      if (newline >= MAX_LINE_BYTES) {
        this.failTooLarge();
        return;
      }
      const raw = this.buffer.subarray(0, newline).toString("utf8");
      this.buffer = this.buffer.subarray(newline + 1);
      this.dispatchLine(raw);
    }
  }

  /** §12.1: 65536 bytes without a newline: reply E_TOO_LARGE, discard, close. */
  private failTooLarge(): void {
    this.oversized = true;
    this.buffer = Buffer.alloc(0);
    this.endWhenFlushed = true;
    this.write({
      id: null,
      ok: false,
      error: { code: "E_TOO_LARGE", message: "request line exceeds 65536 bytes" },
    });
  }

  // -------------------------------------------------------------------------
  // One line: parse, validate, dispatch (§12.1, §12.2)
  // -------------------------------------------------------------------------

  private dispatchLine(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") return; // §12.1: an empty line is ignored

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.writeParseError();
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      this.writeParseError();
      return;
    }

    const request = value as Record<string, unknown>;
    const id = Object.prototype.hasOwnProperty.call(request, "id") ? request.id : null;

    const cmd = request.cmd;
    if (typeof cmd !== "string") {
      this.writeError(id, { code: "E_BAD_ARGS", message: "cmd must be a string", field: "cmd" });
      return;
    }

    const args = this.readArgs(id, request.args);
    if (args === null) return; // readArgs already replied

    if (!Object.prototype.hasOwnProperty.call(this.server.commands, cmd)) {
      this.writeError(id, { code: "E_UNKNOWN_CMD", message: `unknown command: ${cmd}` });
      return;
    }

    this.server.dispatch(this, { id, cmd, args });
  }

  /** §12.1: `args` absent or null is `{}`; anything that is not an object is E_BAD_ARGS. */
  private readArgs(id: unknown, raw: unknown): Record<string, unknown> | null {
    if (raw === undefined || raw === null) return {};
    if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
    this.writeError(id, {
      code: "E_BAD_ARGS",
      message: "args must be an object",
      field: "args",
    });
    return null;
  }

  private writeParseError(): void {
    this.writeError(null, { code: "E_PARSE", message: "request line is not a JSON object" });
  }

  private writeError(id: unknown, error: ClientError): void {
    this.write({ id, ok: false, error });
  }

  // -------------------------------------------------------------------------
  // Outgoing lines: replies and pushed events share one ordered queue (§12.4)
  // -------------------------------------------------------------------------

  markSubscribed(): void {
    this.subscribed = true;
  }

  sendOutcome(id: unknown, outcome: CommandOutcome): void {
    if (outcome.ok) this.write({ id, ok: true, result: outcome.result });
    else this.write({ id, ok: false, error: outcome.error });
  }

  /** The fallback reply when a handler throws or its result cannot be serialised. */
  failSafely(id: unknown): void {
    try {
      this.write({ id, ok: false, error: { code: "E_STATE", message: "command failed" } });
    } catch {
      // Nothing left to try; a broken reply must not break the connection.
    }
  }

  /** §12.4: queue one pushed event line for this (subscribed) connection. */
  pushEventLine(line: string): void {
    if (!this.subscribed) return;
    this.push(line, true);
  }

  private write(reply: ClientReply): void {
    this.push(`${JSON.stringify(reply)}\n`, false);
  }

  private push(line: string, event: boolean): void {
    if (this.closed) return;
    if (event) {
      if (this.queuedEvents >= MAX_QUEUED_EVENTS) {
        const oldest = this.outbox.findIndex((item) => item.event);
        if (oldest !== -1) {
          this.outbox.splice(oldest, 1);
          this.queuedEvents -= 1;
          this.dropped += 1;
        }
      }
      this.queuedEvents += 1;
    }
    this.outbox.push({ line, event });
    this.flush();
  }

  /** Writes what the socket accepts; the rest waits for `drain` (§12.4). */
  private flush(): void {
    if (this.backpressured || this.closed) return;
    while (this.outbox.length > 0) {
      if (this.dropped > 0) {
        // §12.4: one lagged line before the backlog, with the number dropped.
        this.outbox.unshift({
          line: `${JSON.stringify({ event: "lagged", dropped: this.dropped })}\n`,
          event: false,
        });
        this.dropped = 0;
      }
      const item = this.outbox[0] as OutboxItem;
      this.outbox.shift();
      if (item.event) this.queuedEvents -= 1;
      if (this.socket.destroyed || !this.socket.writable) return;
      let accepted: boolean;
      try {
        accepted = this.socket.write(item.line);
      } catch {
        return;
      }
      if (!accepted) {
        this.backpressured = true;
        return;
      }
    }
    if (this.endWhenFlushed) {
      this.endWhenFlushed = false;
      this.socket.end();
    }
  }

  destroy(): void {
    this.closed = true;
    this.outbox = [];
    this.queuedEvents = 0;
    this.socket.destroy();
  }
}
