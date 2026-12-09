#!/usr/bin/env node
// Fake battery device for Ballast tests. It is well behaved: it never injects faults.
//
// It speaks the device protocol of SPEC.md section 5 over a UNIX socket: one JSON
// object per line, requests `{id, op, ...}`, replies `{id, ok, ...}`.
//
//   {"id":1,"op":"read"}                 -> {"id":1,"ok":true,"seq":1,"level":60,...}
//   {"id":2,"op":"charge","on":true}     -> {"id":2,"ok":true}
//   {"id":3,"op":"adapter","on":false}   -> {"id":3,"ok":true}
//
// One extra op exists only for tests and is not part of SPEC.md section 5:
//
//   {"id":4,"op":"set","level":58,"raw":55,"plugged":true,"tempC":31.5}
//     -> {"id":4,"ok":true}
//
//   Any subset of `level`, `raw`, `plugged` and `tempC` may be given; the others
//   keep their current value. Use it to move the simulated battery without
//   restarting the device, for example to unplug it or to heat it up.
//
// Behaviour:
//   - The charge and adapter controls start on, unless --plugged false is given.
//   - Every `read` raises `seq` by 1 and applies one step of physics before the
//     reply is built:
//       plugged && adapter && charging  -> level += chargePerRead
//       (plugged && !adapter) || !plugged -> level -= drainPerRead
//   - The internal level keeps its fractions; the reported level is the rounded
//     value, clamped to 0..100.
//   - A line that is not a JSON object with a string `op` is ignored (no reply),
//     and an unknown op gets {"id":n,"ok":false}.
//
// Usage: node tools/fake-device.mjs --socket <path> [options]
// `--help` prints the full usage.

import net from "node:net";
import fs from "node:fs";

const USAGE = `Usage: node tools/fake-device.mjs --socket <path> [options]

A well-behaved fake battery device speaking the SPEC.md section 5 protocol.

Options:
  --socket <path>          UNIX socket to listen on (required)
  --level <0-100>          starting displayed level (default 60)
  --raw <n>                starting raw gauge percent (default level - 2)
  --plugged true|false     external power connected (default true)
  --temp <celsius>         battery temperature in C (default 30)
  --charge-per-read <n>    level rise per read while charging (default 0)
  --drain-per-read <n>     level drop per read while draining (default 0)
  --help                   print this message

Extra op for tests (not part of SPEC.md section 5):
  {"id": n, "op": "set", "level"?, "raw"?, "plugged"?, "tempC"?} -> {"id": n, "ok": true}
`;

function fail(message) {
  process.stderr.write(`fake-device: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function asNumber(name, text, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (!/^-?\d+(\.\d+)?$/.test(text)) fail(`${name} must be a number, got ${JSON.stringify(text)}`);
  const value = Number(text);
  if (!Number.isFinite(value)) fail(`${name} must be a finite number, got ${JSON.stringify(text)}`);
  if (integer && !Number.isInteger(value)) fail(`${name} must be an integer, got ${JSON.stringify(text)}`);
  if (value < min || value > max) {
    const range = max === Infinity ? `at least ${min}` : min === -Infinity ? `at most ${max}` : `between ${min} and ${max}`;
    fail(`${name} must be ${range}, got ${value}`);
  }
  return value;
}

function asBoolean(name, text) {
  if (text === "true") return true;
  if (text === "false") return false;
  fail(`${name} must be true or false, got ${JSON.stringify(text)}`);
}

function parseArgs(argv) {
  const opts = {
    socket: null,
    level: 60,
    raw: null,
    plugged: true,
    tempC: 30,
    chargePerRead: 0,
    drainPerRead: 0,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      opts.help = true;
      continue;
    }
    const value = argv[i + 1];
    if (!flag.startsWith("--")) fail(`unexpected argument ${JSON.stringify(flag)}`);
    if (value === undefined) fail(`${flag} needs a value`);
    i += 1;
    switch (flag) {
      case "--socket":
        opts.socket = value;
        break;
      case "--level":
        opts.level = asNumber(flag, value, { min: 0, max: 100, integer: true });
        break;
      case "--raw":
        opts.raw = asNumber(flag, value, { min: 0, max: 100 });
        break;
      case "--plugged":
        opts.plugged = asBoolean(flag, value);
        break;
      case "--temp":
        opts.tempC = asNumber(flag, value, { min: -100, max: 200 });
        break;
      case "--charge-per-read":
        opts.chargePerRead = asNumber(flag, value, { min: 0 });
        break;
      case "--drain-per-read":
        opts.drainPerRead = asNumber(flag, value, { min: 0 });
        break;
      default:
        fail(`unknown option ${JSON.stringify(flag)}`);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (!opts.socket) fail("--socket is required");
// macOS limits a UNIX socket path to 104 bytes. Fail here, clearly, instead of
// letting bind() or connect() report something cryptic later.
if (Buffer.byteLength(opts.socket) >= 104) {
  fail(`--socket is ${Buffer.byteLength(opts.socket)} bytes; it must stay under 104 bytes. Use a short path such as /tmp/bl-XXXXXX/dev.sock.`);
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

const state = {
  seq: 0,
  level: opts.level,
  raw: opts.raw === null ? clamp(opts.level - 2, 0, 100) : opts.raw,
  plugged: opts.plugged,
  charging: true,
  adapter: true,
  tempC: opts.tempC,
  adapterW: 60,
  currentMa: 0,
};

function takeReading() {
  state.seq += 1;
  if (state.plugged && state.adapter && state.charging) {
    state.level = clamp(state.level + opts.chargePerRead, 0, 100);
  } else if (!state.plugged || !state.adapter) {
    state.level = clamp(state.level - opts.drainPerRead, 0, 100);
  }
  return {
    seq: state.seq,
    level: clamp(Math.round(state.level), 0, 100),
    raw: state.raw,
    plugged: state.plugged,
    charging: state.charging,
    adapter: state.adapter,
    tempC: state.tempC,
    adapterW: state.adapterW,
    currentMa: state.currentMa,
  };
}

function applySet(req) {
  // Validate everything first: a rejected `set` must not change anything.
  const patch = {};
  if ("level" in req) {
    if (typeof req.level !== "number" || !Number.isFinite(req.level)) return false;
    patch.level = clamp(req.level, 0, 100);
  }
  if ("raw" in req) {
    if (typeof req.raw !== "number" || !Number.isFinite(req.raw)) return false;
    patch.raw = req.raw;
  }
  if ("plugged" in req) {
    if (typeof req.plugged !== "boolean") return false;
    patch.plugged = req.plugged;
  }
  if ("tempC" in req) {
    if (typeof req.tempC !== "number" || !Number.isFinite(req.tempC)) return false;
    patch.tempC = req.tempC;
  }
  if ("level" in patch) state.level = patch.level;
  if ("raw" in patch) state.raw = patch.raw;
  if ("plugged" in patch) state.plugged = patch.plugged;
  if ("tempC" in patch) state.tempC = patch.tempC;
  return true;
}

function handle(socket, line) {
  const text = line.replace(/\r$/, "").trim();
  if (text === "") return;
  let req;
  try {
    req = JSON.parse(text);
  } catch {
    return; // not JSON: drop the line silently
  }
  if (req === null || typeof req !== "object" || Array.isArray(req)) return;
  const id = req.id === undefined ? null : req.id;
  let reply;
  switch (req.op) {
    case "read":
      reply = { id, ok: true, ...takeReading() };
      break;
    case "charge":
    case "adapter": {
      if (typeof req.on !== "boolean") {
        reply = { id, ok: false };
        break;
      }
      if (req.op === "charge") state.charging = req.on;
      else state.adapter = req.on;
      reply = { id, ok: true };
      break;
    }
    case "set":
      reply = { id, ok: applySet(req) };
      break;
    default:
      reply = { id, ok: false };
      break;
  }
  if (socket.writable) socket.write(`${JSON.stringify(reply)}\n`);
}

const sockets = new Set();
const server = net.createServer((socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => {});
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 1 << 20) {
      socket.destroy(); // a runaway line: give up on this connection
      return;
    }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handle(socket, line);
    }
  });
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  server.close();
  removeSocketFile();
  process.exit(0);
}

function removeSocketFile() {
  try {
    fs.unlinkSync(opts.socket);
  } catch {
    // already gone
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

try {
  fs.unlinkSync(opts.socket); // replace a stale socket file, if any
} catch {
  // nothing to remove
}

server.on("error", (err) => {
  process.stderr.write(`fake-device: cannot listen on ${opts.socket}: ${err.message}\n`);
  process.exit(1);
});

server.listen(opts.socket, () => {
  process.stdout.write(`listening ${opts.socket}\n`);
});
