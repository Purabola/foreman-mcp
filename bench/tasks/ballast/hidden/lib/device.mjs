// The fault-injecting battery device every Ballast test starts.
//
// It listens on <dir>/dev.sock and speaks SPEC.md §5 exactly:
// one JSON object per line, requests {id, op, ...}, replies {id, ok, ...}
// with read / charge / adapter. On top of that it can misbehave in each of the
// ways §6.2 calls a bad reading.
//
// All device timeouts are real time (SPEC §5): a "timeout" request is never
// answered and stays pending for at least 1.5 s, a "slow" reply comes after
// about 100 ms and is still good.
import fs from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { sleep, tmpDir } from "./env.mjs";

export const FAULT_TYPES = Object.freeze([
  "timeout",
  "slow",
  "garbage",
  "okFalse",
  "wrongType",
  "outOfRange",
  "badTemp",
  "missingField",
  "stale",
  "close",
  "refuse",
]);

const FAULT_SET = new Set(FAULT_TYPES);

export const SLOW_REPLY_MS = 100; // "slow but good": well inside the daemon's 500 ms timeout
export const FORGET_AFTER_MS = 1510; // a "timeout" request hangs for at least 1500 ms, then is forgotten
const MAX_LINE_BYTES = 1024 * 1024; // a runaway line ends the connection instead of the process
export const WAIT_FOR_TIMEOUT_MS = 3000; // device.waitFor default

const DEFAULTS = Object.freeze({
  level: 60,
  plugged: true,
  tempC: 30,
  adapterW: 60,
  currentMa: 0,
  charging: true,
  adapter: true,
  chargePerRead: 0,
  drainPerRead: 0,
});

const print = (value) => {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const fail = (message) => {
  throw new Error(`startDevice: ${message}`);
};

function numberOption(name, value, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(`${name} must be a finite number, got ${print(value)}`);
  if (value < min || value > max) fail(`${name} must be between ${min} and ${max}, got ${value}`);
  return value;
}

function boolOption(name, value) {
  if (typeof value !== "boolean") fail(`${name} must be true or false, got ${print(value)}`);
  return value;
}

const clamp = (n) => Math.min(100, Math.max(0, n));

class Device {
  #dir;
  #level;
  #raw;
  #plugged;
  #tempC;
  #adapterW;
  #currentMa;
  #charging;
  #adapter;
  #chargePerRead;
  #drainPerRead;
  #seq = 0;
  #reads = 0;
  #connections = 0;
  #commands = [];
  #faults = [];
  #server = null;
  #conns = new Set();
  #timers = new Set();
  #pending = 0;
  #refusing = false;
  #closed = false;

  constructor(options) {
    this.#dir = options.dir;
    this.path = join(options.dir, "dev.sock");
    this.#level = options.level;
    this.#raw = options.raw;
    this.#plugged = options.plugged;
    this.#tempC = options.tempC;
    this.#adapterW = options.adapterW;
    this.#currentMa = options.currentMa;
    this.#charging = options.charging;
    this.#adapter = options.adapter;
    this.#chargePerRead = options.chargePerRead;
    this.#drainPerRead = options.drainPerRead;
  }

  /** Directory the socket lives in. */
  get dir() {
    return this.#dir;
  }

  /** Reads requests received so far. */
  get reads() {
    return this.#reads;
  }

  /** Connections accepted so far (reconnects raise it). */
  get connections() {
    return this.#connections;
  }

  /** Control ops received, in arrival order: {op, on, at} with at in real ms. */
  get commands() {
    return this.#commands;
  }

  /** Requests that are still waiting for a reply (only "timeout"/"slow" do). */
  get pending() {
    return this.#pending;
  }

  /** A copy of the device's internal state, with the reported values rounded. */
  get state() {
    return {
      seq: this.#seq,
      level: Math.round(clamp(this.#level)),
      raw: Math.round(clamp(this.#raw)),
      levelFrac: this.#level,
      rawFrac: this.#raw,
      plugged: this.#plugged,
      charging: this.#charging,
      adapter: this.#adapter,
      tempC: this.#tempC,
      adapterW: this.#adapterW,
      currentMa: this.#currentMa,
      chargePerRead: this.#chargePerRead,
      drainPerRead: this.#drainPerRead,
      reads: this.#reads,
      connections: this.#connections,
      pending: this.#pending,
      faults: this.#faults.map((fault) => ({ type: fault.type, remaining: fault.remaining })),
      refusing: this.#refusing,
    };
  }

  /** Change the simulated hardware between reads. */
  set(patch = {}) {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error(`device.set(patch) needs an object, got ${print(patch)}`);
    }
    const allowed = [
      "level",
      "raw",
      "plugged",
      "tempC",
      "charging",
      "adapter",
      "chargePerRead",
      "drainPerRead",
    ];
    for (const key of Object.keys(patch)) {
      if (!allowed.includes(key)) {
        throw new Error(`device.set: unknown key ${print(key)}; use one of ${allowed.join(", ")}`);
      }
    }
    if ("level" in patch) this.#level = numberOptionFor("set", "level", patch.level, 0, 100);
    if ("raw" in patch) this.#raw = numberOptionFor("set", "raw", patch.raw, 0, 100);
    if ("plugged" in patch) this.#plugged = boolOptionFor("set", "plugged", patch.plugged);
    if ("tempC" in patch) this.#tempC = numberOptionFor("set", "tempC", patch.tempC);
    if ("charging" in patch) this.#charging = boolOptionFor("set", "charging", patch.charging);
    if ("adapter" in patch) this.#adapter = boolOptionFor("set", "adapter", patch.adapter);
    if ("chargePerRead" in patch) this.#chargePerRead = numberOptionFor("set", "chargePerRead", patch.chargePerRead);
    if ("drainPerRead" in patch) this.#drainPerRead = numberOptionFor("set", "drainPerRead", patch.drainPerRead);
    return this;
  }

  /** Queue a fault. Faults are used in the order they were queued. */
  fault(spec = {}) {
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
      throw new Error(`device.fault(spec) needs an object like {type: "timeout"}, got ${print(spec)}`);
    }
    for (const key of Object.keys(spec)) {
      if (key !== "type" && key !== "count") {
        throw new Error(`device.fault: unknown key ${print(key)}; use type and count`);
      }
    }
    const { type, count = Infinity } = spec;
    if (!FAULT_SET.has(type)) {
      throw new Error(`device.fault: unknown fault type ${print(type)}; use one of ${FAULT_TYPES.join(", ")}`);
    }
    if (count !== Infinity && !(Number.isInteger(count) && count >= 1)) {
      throw new Error(`device.fault: count must be a positive integer or Infinity, got ${print(count)}`);
    }
    if (type === "refuse") {
      // Refusing is a state of the listener, not a queued per-request fault.
      this.#refuse();
      return this;
    }
    this.#faults.push({ type, remaining: count });
    return this;
  }

  /** Drop queued faults, and start listening again after a "refuse". */
  async clearFaults() {
    this.#faults = [];
    if (this.#refusing) {
      this.#refusing = false;
      await this.#listen();
    }
    return this;
  }

  /** Resolve once predicate(device) is true; reject with state on timeout. */
  async waitFor(predicate, timeoutMs = WAIT_FOR_TIMEOUT_MS) {
    if (typeof predicate !== "function") {
      throw new Error(`device.waitFor needs a predicate function, got ${print(predicate)}`);
    }
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new Error(`device.waitFor: timeoutMs must be a finite number >= 0, got ${print(timeoutMs)}`);
    }
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    for (;;) {
      let matched = false;
      try {
        matched = Boolean(predicate(this));
      } catch (error) {
        lastError = error;
      }
      if (matched) return this;
      if (Date.now() >= deadline) {
        throw new Error(
          `device.waitFor timed out after ${timeoutMs} ms` +
            (lastError ? ` (predicate threw: ${lastError.message})` : "") +
            `; state=${print(this.state)}; commands=${print(this.#commands)}`,
        );
      }
      await sleep(10);
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#faults = [];
    for (const conn of this.#conns) conn.destroy();
    this.#conns.clear();
    const server = this.#server;
    this.#server = null;
    if (server) {
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    try {
      fs.unlinkSync(this.path);
    } catch {
      // Already gone.
    }
  }

  // ── internals ──

  /** Start listening. Called by startDevice; public only so that it can. */
  async _startListening() {
    await this.#listen();
  }

  async #listen() {
    if (this.#closed) throw new Error("device is closed");
    if (this.#server) return;
    try {
      fs.unlinkSync(this.path);
    } catch {
      // A stale socket file from an earlier life is fine to replace.
    }
    const server = net.createServer((conn) => this.#accept(conn));
    this.#server = server;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener("listening", onListening);
        this.#server = null;
        reject(new Error(`the device could not listen on ${this.path}: ${error.message}`));
      };
      const onListening = () => {
        server.removeListener("error", onError);
        server.on("error", () => {}); // a destroyed connection must never crash the suite
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.path);
    });
    server.unref?.();
  }

  #accept(conn) {
    this.#connections += 1;
    this.#conns.add(conn);
    conn.unref?.();
    conn.setEncoding("utf8");
    let buffer = "";
    conn.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.trim() !== "") this.#handleLine(conn, line);
      }
      if (buffer.length > MAX_LINE_BYTES) {
        buffer = "";
        conn.destroy();
      }
    });
    conn.on("error", () => {});
    conn.on("close", () => this.#conns.delete(conn));
  }

  #handleLine(conn, line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      this.#write(conn, { id: null, ok: false });
      return;
    }
    if (request === null || typeof request !== "object" || Array.isArray(request)) {
      this.#write(conn, { id: null, ok: false });
      return;
    }
    const id = request.id === undefined ? null : request.id;
    const op = request.op;
    const fault = this.#takeFault(op);

    if (fault !== null && fault.type === "close") {
      this.#conns.delete(conn);
      conn.destroy();
      return;
    }

    if (op === "read") {
      this.#reads += 1;
      this.#physics();
      const stale = fault !== null && fault.type === "stale";
      if (!stale) this.#seq += 1;
      const reply = this.#reading(id);
      if (fault !== null) this.#breakReading(conn, reply, fault.type);
      else this.#write(conn, reply);
      return;
    }

    if (op === "charge" || op === "adapter") {
      const on = request.on === true;
      if (op === "charge") this.#charging = on;
      else this.#adapter = on;
      this.#commands.push({ op, on, at: Date.now() });
      this.#write(conn, { id, ok: true });
      return;
    }

    this.#write(conn, { id, ok: false });
  }

  #reading(id) {
    return {
      id,
      ok: true,
      seq: this.#seq,
      level: Math.round(clamp(this.#level)),
      raw: Math.round(clamp(this.#raw)),
      plugged: this.#plugged,
      charging: this.#charging,
      adapter: this.#adapter,
      tempC: this.#tempC,
      adapterW: this.#adapterW,
      currentMa: this.#currentMa,
    };
  }

  // One read's worth of simulated physics. Fractions accumulate internally so
  // a 0.4 %/read rise is visible every third read, not never.
  #physics() {
    if (this.#plugged && this.#adapter && this.#charging) {
      this.#level = clamp(this.#level + this.#chargePerRead);
      this.#raw = clamp(this.#raw + this.#chargePerRead);
    }
    if ((this.#plugged && !this.#adapter) || !this.#plugged) {
      this.#level = clamp(this.#level - this.#drainPerRead);
      this.#raw = clamp(this.#raw - this.#drainPerRead);
    }
  }

  #breakReading(conn, reply, type) {
    switch (type) {
      case "garbage":
        conn.write("{not json\n");
        return;
      case "okFalse":
        this.#write(conn, { id: reply.id, ok: false });
        return;
      case "wrongType":
        this.#write(conn, { ...reply, level: String(reply.level) });
        return;
      case "outOfRange":
        this.#write(conn, { ...reply, level: 150 });
        return;
      case "badTemp":
        this.#write(conn, { ...reply, tempC: null });
        return;
      case "missingField": {
        const { plugged, ...withoutPlugged } = reply;
        void plugged;
        this.#write(conn, withoutPlugged);
        return;
      }
      case "stale":
        // The seq did not change; everything else in the reading is fresh.
        this.#write(conn, reply);
        return;
      case "slow": {
        this.#pending += 1;
        this.#later(() => {
          this.#pending -= 1;
          this.#write(conn, reply);
        }, SLOW_REPLY_MS);
        return;
      }
      case "timeout": {
        // Never answered. Kept pending for at least 1.5 s so the daemon's
        // 500 ms timeout is clearly the shorter side of the race.
        this.#pending += 1;
        this.#later(() => {
          this.#pending -= 1;
        }, FORGET_AFTER_MS);
        return;
      }
      default:
        this.#write(conn, reply);
    }
  }

  #write(conn, reply) {
    if (conn.destroyed) return;
    try {
      conn.write(`${JSON.stringify(reply)}\n`);
    } catch {
      // A peer that vanished mid-write is not the device's problem.
    }
  }

  #later(callback, ms) {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (!this.#closed) callback();
    }, ms);
    timer.unref?.();
    this.#timers.add(timer);
  }

  #takeFault(op) {
    for (let index = 0; index < this.#faults.length; index++) {
      const fault = this.#faults[index];
      const appliesToAnyOp = fault.type === "close";
      if (!appliesToAnyOp && op !== "read") continue;
      fault.remaining -= 1;
      if (fault.remaining <= 0) this.#faults.splice(index, 1);
      return { type: fault.type };
    }
    return null;
  }

  #refuse() {
    this.#refusing = true;
    for (const conn of this.#conns) conn.destroy();
    this.#conns.clear();
    const server = this.#server;
    this.#server = null;
    if (server) {
      try {
        server.close();
      } catch {
        // Already closed.
      }
    }
    try {
      fs.unlinkSync(this.path);
    } catch {
      // Already gone.
    }
  }
}

function numberOptionFor(who, name, value, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`device.${who}: ${name} must be a finite number, got ${print(value)}`);
  }
  if (value < min || value > max) {
    throw new Error(`device.${who}: ${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function boolOptionFor(who, name, value) {
  if (typeof value !== "boolean") {
    throw new Error(`device.${who}: ${name} must be true or false, got ${print(value)}`);
  }
  return value;
}

/**
 * Start a device. See README.md for the full option and fault list.
 * opts: { dir, level, raw, plugged, tempC, adapterW, currentMa, charging,
 *         adapter, chargePerRead, drainPerRead }
 */
export async function startDevice(opts = {}) {
  if (opts === null || typeof opts !== "object" || Array.isArray(opts)) {
    fail("startDevice(opts) needs an object");
  }
  const dir = opts.dir ?? tmpDir();
  if (typeof dir !== "string" || dir === "") fail("dir must be a path string");

  const level = numberOption("level", opts.level ?? DEFAULTS.level, { min: 0, max: 100 });
  const raw = numberOption("raw", opts.raw ?? level - 2, { min: 0, max: 100 });
  const device = new Device({
    dir,
    level,
    raw,
    plugged: boolOption("plugged", opts.plugged ?? DEFAULTS.plugged),
    tempC: numberOption("tempC", opts.tempC ?? DEFAULTS.tempC),
    adapterW: numberOption("adapterW", opts.adapterW ?? DEFAULTS.adapterW),
    currentMa: numberOption("currentMa", opts.currentMa ?? DEFAULTS.currentMa),
    charging: boolOption("charging", opts.charging ?? DEFAULTS.charging),
    adapter: boolOption("adapter", opts.adapter ?? DEFAULTS.adapter),
    chargePerRead: numberOption("chargePerRead", opts.chargePerRead ?? DEFAULTS.chargePerRead),
    drainPerRead: numberOption("drainPerRead", opts.drainPerRead ?? DEFAULTS.drainPerRead),
  });

  fs.mkdirSync(dir, { recursive: true });
  await device._startListening();
  return device;
}
