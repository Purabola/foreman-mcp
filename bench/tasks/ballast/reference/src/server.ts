/**
 * The client socket server (§12): framing, error codes, reply order, global
 * serialisation of commands, and pushed events with the slow-subscriber rule.
 *
 * Command behaviour lives in the handler map; daemon.ts builds it.
 */

import type { CommandMap, Event } from "./types.js";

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
  throw new Error("not implemented");
}

/**
 * §12.1: runs `task` once nothing else is running — one at a time, in call
 * order. The server sends every command through it; the daemon also wraps its
 * real-time poll timer in it, so a poll and a command never overlap.
 */
export function serialize<T>(task: () => Promise<T>): Promise<T> {
  throw new Error("not implemented");
}
