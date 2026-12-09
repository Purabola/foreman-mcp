// A client for the daemon's own UNIX socket (SPEC.md §12).
//
// One JSON object per line. Replies to requests come in request order on one
// connection, so this client matches them by order; pushed events (`event`
// instead of `ok`) are collected in `client.events`.
import fs from "node:fs";
import net from "node:net";
import { join } from "node:path";

export const DEFAULT_EVENT_TIMEOUT_MS = 3000;

class Client {
  #socket;
  #buffer = "";
  #waiters = [];
  #replies = [];
  #nextId = 0;
  #consumed = new Set();
  #closedResolve;
  #closeError = null;
  #closed;

  constructor(socket) {
    this.#socket = socket;
    /** Pushed events received so far, in arrival order. */
    this.events = [];
    /** Names of the commands this client sent, in order (handy in messages). */
    this.sent = [];
    this.#closed = new Promise((resolve) => (this.#closedResolve = resolve));

    socket.setEncoding("utf8");
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("error", (error) => {
      this.#closeError = error;
    });
    socket.on("close", () => {
      this.#failWaiters(new Error(`the daemon closed the connection${this.#closeError ? `: ${this.#closeError.message}` : ""}`));
      this.#closedResolve({ error: this.#closeError });
    });
  }

  /** Resolves when the connection closes, with {error} for an abnormal close. */
  get closed() {
    return this.#closed;
  }

  get destroyed() {
    return this.#socket.destroyed;
  }

  #onData(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf("\n")) >= 0) {
      const raw = this.#buffer.slice(0, index).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(index + 1);
      if (raw.trim() === "") continue;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        this.#deliver({ parseError: true, line: raw });
        continue;
      }
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "event" in parsed) {
        this.events.push(parsed);
        continue;
      }
      this.#deliver(parsed);
    }
  }

  #deliver(reply) {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.resolve(reply);
      return;
    }
    this.#replies.push(reply);
  }

  #failWaiters(error) {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  /**
   * Send one request and resolve with the next reply on this connection.
   * The reply is returned as it arrived: `{ok: true, result}` or
   * `{ok: false, error}` (never thrown). A line that is not JSON resolves to
   * `{parseError: true, line}`.
   */
  request(cmd, args) {
    const id = ++this.#nextId;
    const pending = this.nextReply();
    const request = { id, cmd };
    if (args !== undefined) request.args = args;
    this.sent.push(cmd);
    this.#write(`${JSON.stringify(request)}\n`);
    return pending;
  }

  /** Write raw text exactly as given (no newline added). */
  raw(text) {
    this.#write(text);
  }

  /** Resolve with the next reply that has no waiter, or the next one to arrive. */
  nextReply() {
    if (this.#replies.length > 0) return Promise.resolve(this.#replies.shift());
    return new Promise((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
    });
  }

  /**
   * Resolve with the first event matching predicate that no other waitEvent
   * call has claimed, or reject after timeoutMs.
   */
  waitEvent(predicate, timeoutMs = DEFAULT_EVENT_TIMEOUT_MS) {
    if (typeof predicate !== "function") {
      return Promise.reject(new Error("client.waitEvent needs a predicate function"));
    }
    const existing = this.#findEvent(predicate);
    if (existing !== null) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        const found = this.#findEvent(predicate);
        if (found !== null) {
          clearInterval(timer);
          resolve(found);
          return;
        }
        if (Date.now() >= deadline) {
          clearInterval(timer);
          reject(
            new Error(
              `client.waitEvent timed out after ${timeoutMs} ms; events so far: ${JSON.stringify(this.events)}`,
            ),
          );
        }
      };
      const timer = setInterval(poll, 10);
      poll();
    });
  }

  #findEvent(predicate) {
    for (let index = 0; index < this.events.length; index++) {
      if (this.#consumed.has(index)) continue;
      let matched = false;
      try {
        matched = Boolean(predicate(this.events[index]));
      } catch {
        matched = false;
      }
      if (matched) {
        this.#consumed.add(index);
        return this.events[index];
      }
    }
    return null;
  }

  #write(text) {
    try {
      this.#socket.write(text);
    } catch {
      // A write to a closed socket is reported by the next reply/close.
    }
  }

  /** Half-close the connection and wait briefly for the daemon's close. */
  async close() {
    if (this.#socket.destroyed) return;
    try {
      this.#socket.end();
    } catch {
      // Already closing.
    }
    const timer = new Promise((resolve) => setTimeout(resolve, 500));
    await Promise.race([this.#closed, timer]);
    if (!this.#socket.destroyed) this.#socket.destroy();
  }
}

/** Connect to a daemon socket. Rejects with the socket error if it cannot. */
export async function connect(socketPath) {
  if (typeof socketPath !== "string" || socketPath === "") {
    throw new Error(`connect(socketPath) needs a path string, got ${JSON.stringify(socketPath)}`);
  }
  const socket = net.connect(socketPath);
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      socket.removeListener("connect", onConnect);
      socket.destroy();
      reject(new Error(`could not connect to ${socketPath}: ${error.message}`));
    };
    const onConnect = () => {
      socket.removeListener("error", onError);
      resolve();
    };
    socket.once("error", onError);
    socket.once("connect", onConnect);
  });
  return new Client(socket);
}

// ── convenience wrappers ──

function resultOrThrow(reply, what) {
  if (reply === null || typeof reply !== "object") {
    throw new Error(`${what}: expected a reply object, got ${JSON.stringify(reply)}`);
  }
  if (reply.parseError) throw new Error(`${what}: the daemon sent a line that is not JSON: ${reply.line}`);
  if (reply.ok !== true) throw new Error(`${what}: the daemon replied with an error: ${JSON.stringify(reply.error)}`);
  return reply.result;
}

/** `clock.advance`; resolves with the new clock value, throws on an error reply. */
export async function advance(client, ms) {
  return resultOrThrow(await client.request("clock.advance", { ms }), "clock.advance").now;
}

/** `clock.jump`; resolves with the new clock value, throws on an error reply. */
export async function jump(client, ms) {
  return resultOrThrow(await client.request("clock.jump", { ms }), "clock.jump").now;
}

/** `status`; resolves with the result object, throws on an error reply. */
export async function status(client) {
  return resultOrThrow(await client.request("status"), "status");
}

/** Parsed lines of <stateDir>/events.jsonl; [] when the file does not exist. */
export function readEvents(stateDir) {
  const file = join(stateDir, "events.jsonl");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const events = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    events.push(JSON.parse(line));
  }
  return events;
}

/** Parsed JSON file. Throws a short readable error when the file is missing. */
export function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`could not read ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }
}
