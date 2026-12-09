/**
 * Device client (§5, §6.1, §6.2, §6.3).
 *
 * The daemon is the client of the battery device: one JSON object per line, one
 * request in flight at a time, every request waiting at most 500 ms of real
 * time. All state that outlives a single call lives on `core`.
 *
 * The connection and the request counter are module state: there is one device
 * per daemon process. Lines that do not answer the in-flight request (a wrong
 * `id`, or anything arriving while nothing is in flight) are discarded, so a
 * late reply can never be mistaken for the next one.
 */

import * as net from "node:net";

import type { ControlOp, Core, Reading, ReadResult } from "./types.js";

/** §5: every request waits at most 500 ms of real time for its reply. */
const REPLY_TIMEOUT_MS = 500;

/** §6.3: a reading whose `seq` has not changed for 10 s of clock time is stale. */
const STALE_MS = 10000;

/** What came back for one request, before the §6.2 field and stale checks. */
type Exchange =
  | { kind: "reply"; value: Record<string, unknown> }
  | { kind: "parse" }
  | { kind: "timeout" }
  | { kind: "closed" };

/** The one device connection of this process; `null` when there is none (§6.1). */
let connection: net.Socket | null = null;

/** §5: the daemon's own id counter, starting at 1 and rising by 1 per request. */
let nextId = 1;

/** Bytes received for the line that has not been terminated by `\n` yet. */
let buffer = "";

/** The request waiting for its reply, if any. Only one is ever in flight (§5). */
let pending: { id: number; settle: (result: Exchange) => void } | null = null;

// ---------------------------------------------------------------------------
// Connection handling (§6.1)
// ---------------------------------------------------------------------------

/**
 * One connect attempt with a 500 ms real-time timeout. Returns the connected
 * socket, or `null` on refusal, a missing socket file or a timeout.
 */
function connectOnce(devicePath: string): Promise<net.Socket | null> {
  return new Promise<net.Socket | null>((resolve) => {
    let socket: net.Socket;
    try {
      socket = net.connect(devicePath);
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(null), REPLY_TIMEOUT_MS);
    function finish(result: net.Socket | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result === null) socket.destroy();
      resolve(result);
    }
    socket.once("connect", () => finish(socket));
    // Keep listening after the attempt settles: a late socket error must not
    // escape as an uncaught `error` event, and `finish` is idempotent.
    socket.on("error", () => finish(null));
  });
}

/** §6.1: opens the device connection when there is none. Never throws. */
export async function ensureConnection(core: Core): Promise<boolean> {
  if (connection !== null && !connection.destroyed) return true;
  connection = null;
  buffer = "";
  const socket = await connectOnce(core.devicePath);
  if (socket === null) return false;
  socket.setEncoding("utf8");
  socket.on("data", onData);
  socket.on("close", onClose);
  connection = socket;
  return true;
}

/** Drops the connection (and any waiter) without sending anything. */
function dropConnection(): void {
  const socket = connection;
  connection = null;
  buffer = "";
  const waiting = pending;
  pending = null;
  if (socket !== null) {
    socket.destroy();
  }
  if (waiting !== null) waiting.settle({ kind: "closed" });
}

/** Closes the device connection, if any; the next request reconnects. */
export function closeDevice(_core: Core): void {
  dropConnection();
}

// ---------------------------------------------------------------------------
// Framing and reply matching (§5, §6.2)
// ---------------------------------------------------------------------------

function onData(chunk: string): void {
  buffer += chunk;
  let index: number;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).replace(/\r$/, "");
    buffer = buffer.slice(index + 1);
    handleLine(line);
  }
}

function onClose(): void {
  connection = null;
  buffer = "";
  const waiting = pending;
  pending = null;
  if (waiting !== null) waiting.settle({ kind: "closed" });
}

/**
 * One received line. A line that is not valid JSON while a request is in flight
 * is that request's `parse` failure (§6.2); every other line that cannot answer
 * the in-flight request is discarded and the request keeps waiting.
 */
function handleLine(line: string): void {
  if (line === "") return;
  const waiting = pending;
  if (waiting === null) return; // unsolicited: discard
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    waiting.settle({ kind: "parse" });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return; // no `id` to match: discard, keep waiting
  }
  const reply = parsed as Record<string, unknown>;
  if (reply.id !== waiting.id) return; // not our reply: discard, keep waiting
  waiting.settle({ kind: "reply", value: reply });
}

/**
 * Sends one request and waits for the reply with a 500 ms real-time timeout.
 * The connection is expected to be open; a closed connection resolves `closed`.
 */
function exchange(body: Record<string, unknown>): Promise<Exchange> {
  return new Promise<Exchange>((resolve) => {
    const socket = connection;
    if (socket === null || socket.destroyed) {
      resolve({ kind: "closed" });
      return;
    }
    const id = nextId;
    nextId += 1;
    buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      settle({ kind: "timeout" });
      dropConnection();
    }, REPLY_TIMEOUT_MS);
    function settle(result: Exchange): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending = null;
      resolve(result);
    }
    pending = { id, settle };
    socket.write(`${JSON.stringify({ id, ...body })}\n`);
  });
}

// ---------------------------------------------------------------------------
// read (§5, §6.2, §6.3)
// ---------------------------------------------------------------------------

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Reads the nine `read` fields of §5, or `null` when one is missing or mistyped. */
function parseReading(reply: Record<string, unknown>): Reading | null {
  const { seq, level, raw, plugged, charging, adapter, tempC, adapterW, currentMa } =
    reply;
  if (typeof seq !== "number" || !Number.isInteger(seq)) return null;
  if (typeof level !== "number" || !Number.isInteger(level)) return null;
  if (level < 0 || level > 100) return null;
  if (!isFiniteNumber(raw)) return null;
  if (typeof plugged !== "boolean") return null;
  if (typeof charging !== "boolean") return null;
  if (typeof adapter !== "boolean") return null;
  if (!isFiniteNumber(tempC)) return null;
  if (!isFiniteNumber(adapterW)) return null;
  if (!isFiniteNumber(currentMa)) return null;
  return {
    seq,
    level,
    raw,
    plugged,
    charging,
    adapter,
    tempC,
    adapterW,
    currentMa,
  };
}

/** §6.3: compares `seq` with the last good one and decides whether it is stale. */
function isStale(core: Core, seq: number): boolean {
  if (core.lastSeq !== null && seq === core.lastSeq) {
    return core.seqSince !== null && core.now - core.seqSince >= STALE_MS;
  }
  // Any change of `seq` starts a new sequence, even a smaller one (§6.3).
  core.lastSeq = seq;
  core.seqSince = core.now;
  return false;
}

export async function readDevice(core: Core): Promise<ReadResult> {
  if (!(await ensureConnection(core))) return { ok: false, reason: "connect" };
  const result = await exchange({ op: "read" });
  if (result.kind === "closed") return { ok: false, reason: "connect" };
  if (result.kind === "timeout") return { ok: false, reason: "timeout" };
  if (result.kind === "parse") return { ok: false, reason: "parse" };

  const reply = result.value;
  if (reply.ok === false) return { ok: false, reason: "reply" };
  if (reply.ok !== true) return { ok: false, reason: "field" };
  const reading = parseReading(reply);
  if (reading === null) return { ok: false, reason: "field" };
  if (isStale(core, reading.seq)) return { ok: false, reason: "stale" };
  return { ok: true, reading };
}

// ---------------------------------------------------------------------------
// control commands (§5, §8.2)
// ---------------------------------------------------------------------------

export async function sendControl(
  core: Core,
  op: ControlOp,
  on: boolean,
): Promise<boolean> {
  try {
    if (!(await ensureConnection(core))) return false;
    const result = await exchange({ op, on });
    if (result.kind !== "reply") return false;
    return result.value.ok === true;
  } catch {
    return false;
  }
}
