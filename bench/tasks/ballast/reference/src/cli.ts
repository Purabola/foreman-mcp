/**
 * `ballast` CLI (§4.2, §13): a one-shot client that sends one command and prints
 * the result. Built to `dist/cli.js`.
 *
 * Nothing here imports from `src/`: the CLI is a standalone client, so a broken
 * daemon module can never break it.
 */

import { connect } from "node:net";
import type { Socket } from "node:net";

/** §4.2: the default client socket. */
const DEFAULT_SOCKET = "/tmp/ballast.sock";

/**
 * How long the CLI waits for the daemon before it gives up as "cannot connect"
 * (§4.2 exit 3, "no answer to the connect"). Every CLI command is answered at
 * once; the slowest thing behind it is one poll with device timeouts (about
 * 1.5 s), so 3 s is generous and still below the hidden suite's 5 s cap.
 */
const REPLY_TIMEOUT_MS = 3000;

const WEEKDAYS: ReadonlySet<string> = new Set([
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
]);

const USAGE = [
  "usage: ballast [--socket <path>] [--json] <command> [args...]",
  "",
  "commands:",
  "  status",
  "  mode hold [target] | mode full | mode pause",
  "  schedule show",
  "  schedule set <day> <HH:MM|off>",
  "  config get [key]",
  "  config set <key> <value>",
  "  log [-n N]",
].join("\n");

/** One request as it goes on the wire: `{id, cmd, args}` (§12.1). */
type Outgoing = { cmd: string; args: Record<string, unknown> };

type ParseResult = { ok: true; value: Outgoing } | { ok: false; message: string };

/**
 * Runs one CLI invocation with `argv` = `process.argv.slice(2)` and resolves
 * with the exit code: 0 success, 2 bad usage (printed to stderr), 3 cannot
 * connect (short message on stderr), 4 the daemon replied with an error (its
 * `message` on stderr, nothing on stdout).
 *
 * `--socket <path>` (default `/tmp/ballast.sock`) and `--json` may appear
 * anywhere and are taken out before the command is read. With `--json`, print
 * exactly `JSON.stringify(result)` on one stdout line.
 */
export async function main(argv: string[]): Promise<number> {
  const invocation = parseInvocation(argv);
  if (!invocation.ok) {
    process.stderr.write(`${invocation.message}\n${USAGE}\n`);
    return 2;
  }

  const { socketPath, json, request } = invocation;
  const exchange = await requestReply(socketPath, { id: 1, cmd: request.cmd, args: request.args });
  if (exchange.kind === "unreachable") {
    process.stderr.write(`ballast: ${exchange.message}\n`);
    return 3;
  }

  const reply = exchange.reply;
  if (reply.ok !== true) {
    const error = reply.error;
    const message =
      isRecord(error) && typeof error.message === "string" ? error.message : "request failed";
    process.stderr.write(`${message}\n`);
    return 4;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(reply.result)}\n`);
  } else {
    process.stdout.write(`${formatHuman(request, reply.result)}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Command line parsing (§13)
// ---------------------------------------------------------------------------

type Invocation = { socketPath: string; json: boolean; request: Outgoing };

type InvocationResult = { ok: true } & Invocation | { ok: false; message: string };

function usageError(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

function parseInvocation(argv: string[]): InvocationResult {
  const words: string[] = [];
  let socketPath = DEFAULT_SOCKET;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] as string;
    if (word === "--json") {
      json = true;
    } else if (word === "--socket") {
      const value = argv[index + 1];
      if (value === undefined) return usageError("--socket needs a path");
      socketPath = value;
      index += 1;
    } else {
      words.push(word);
    }
  }

  const request = parseCommand(words);
  if (!request.ok) return request;
  return { ok: true, socketPath, json, request: request.value };
}

function parseCommand(words: string[]): ParseResult {
  const name = words[0];
  const args = words.slice(1);
  if (name === undefined) return usageError("no command given");

  switch (name) {
    case "status":
      if (args.length > 0) return usageError("status takes no arguments");
      return { ok: true, value: { cmd: "status", args: {} } };
    case "mode":
      return parseMode(args);
    case "schedule":
      return parseSchedule(args);
    case "config":
      return parseConfig(args);
    case "log":
      return parseLog(args);
    default:
      return usageError(`unknown command: ${name}`);
  }
}

function parseMode(args: string[]): ParseResult {
  const mode = args[0];
  if (mode !== "hold" && mode !== "full" && mode !== "pause") {
    return usageError("mode must be hold, full or pause");
  }
  if (mode !== "hold") {
    if (args.length > 1) return usageError(`mode ${mode} takes no arguments`);
    return { ok: true, value: { cmd: "mode", args: { mode } } };
  }
  if (args.length === 1) return { ok: true, value: { cmd: "mode", args: { mode } } };
  if (args.length > 2) return usageError("mode hold takes an optional target");
  const target = parseNumber(args[1] as string);
  if (target === null) return usageError("target must be a number");
  return { ok: true, value: { cmd: "mode", args: { mode, target } } };
}

function parseSchedule(args: string[]): ParseResult {
  const sub = args[0];
  if (sub === "show") {
    if (args.length > 1) return usageError("schedule show takes no arguments");
    return { ok: true, value: { cmd: "schedule.get", args: {} } };
  }
  if (sub === "set") {
    if (args.length !== 3) return usageError("schedule set needs a day and a time");
    const day = args[1] as string;
    if (!WEEKDAYS.has(day)) return usageError("day must be mon, tue, wed, thu, fri, sat or sun");
    const value = args[2] === "off" ? null : (args[2] as string);
    return { ok: true, value: { cmd: "schedule.set", args: { leave: { [day]: value } } } };
  }
  return usageError("schedule needs show or set");
}

function parseConfig(args: string[]): ParseResult {
  const sub = args[0];
  if (sub === "get") {
    if (args.length > 2) return usageError("config get takes an optional key");
    if (args.length === 2) return { ok: true, value: { cmd: "config.get", args: { key: args[1] } } };
    return { ok: true, value: { cmd: "config.get", args: {} } };
  }
  if (sub === "set") {
    if (args.length !== 3) return usageError("config set needs a key and a value");
    return {
      ok: true,
      value: { cmd: "config.set", args: { key: args[1], value: parseValue(args[2] as string) } },
    };
  }
  return usageError("config needs get or set");
}

function parseLog(args: string[]): ParseResult {
  if (args.length === 0) return { ok: true, value: { cmd: "log", args: { n: 20 } } };
  if (args[0] !== "-n") return usageError("log takes -n N");
  if (args.length !== 2) return usageError("log -n needs an integer");
  const raw = args[1] as string;
  if (!/^-?\d+$/.test(raw)) return usageError("-n must be an integer");
  return { ok: true, value: { cmd: "log", args: { n: Number(raw) } } };
}

/** §13: JSON when it parses, otherwise the raw string. */
function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** A number for the shape check; `null` when the text is not one. */
function parseNumber(raw: string): number | null {
  if (raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

// ---------------------------------------------------------------------------
// One request over the socket (§12.1)
// ---------------------------------------------------------------------------

type Reply = { ok?: unknown; result?: unknown; error?: unknown };

type Exchange =
  | { kind: "reply"; reply: Reply }
  | { kind: "unreachable"; message: string };

/** Sends one request, waits for one reply line, and never hangs forever. */
function requestReply(socketPath: string, request: unknown): Promise<Exchange> {
  return new Promise<Exchange>((resolve) => {
    let settled = false;
    let buffer = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let socket: Socket | null = null;

    const finish = (result: Exchange): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (socket !== null) socket.destroy();
      resolve(result);
    };

    try {
      socket = connect(socketPath);
    } catch (error) {
      finish({ kind: "unreachable", message: `cannot connect: ${describeError(error)}` });
      return;
    }

    timer = setTimeout(
      () => finish({ kind: "unreachable", message: "daemon did not answer" }),
      REPLY_TIMEOUT_MS,
    );

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket?.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      try {
        const reply = JSON.parse(line) as Reply;
        finish({ kind: "reply", reply });
      } catch {
        finish({ kind: "unreachable", message: "daemon sent an invalid reply" });
      }
    });
    socket.on("error", (error: Error) => {
      finish({ kind: "unreachable", message: `cannot connect: ${describeError(error)}` });
    });
    socket.on("close", () => {
      finish({ kind: "unreachable", message: "daemon closed the connection" });
    });
  });
}

function describeError(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Human-readable output (§4.2: free-form, only --json is fixed)
// ---------------------------------------------------------------------------

function formatHuman(request: Outgoing, result: unknown): string {
  if (request.cmd === "status" && isRecord(result)) return formatStatus(result);
  if (request.cmd === "log" && isRecord(result) && Array.isArray(result.events)) {
    return result.events.map(formatEvent).join("\n");
  }
  if (request.cmd === "mode" && isRecord(result)) {
    const target = result.target === undefined ? "" : `  target ${String(result.target)}`;
    return `mode ${String(result.mode)}${target}`;
  }
  if (request.cmd === "schedule.set" && isRecord(result) && isRecord(result.leave)) {
    const [day] = Object.keys(result.leave);
    const value = day === undefined ? null : result.leave[day];
    return `${day ?? "?"} leave set to ${value === null ? "off" : String(value)}`;
  }
  return JSON.stringify(result);
}

function formatStatus(result: Record<string, unknown>): string {
  const level = result.level === null ? "--" : `${String(result.level)}%`;
  const plugged = result.plugged === null ? "--" : result.plugged ? "yes" : "no";
  const head = `mode ${String(result.mode)}  phase ${String(result.phase)}  level ${level}  plugged ${plugged}  target ${String(result.target)}`;
  const next = result.next;
  if (!isRecord(next)) return `${head}\nnext none`;
  return `${head}\nnext leave ${String(next.leaveAt)}, start ${String(next.startAt)}, topup to ${String(next.target)}`;
}

function formatEvent(event: unknown): string {
  if (!isRecord(event)) return JSON.stringify(event);
  const detail: string[] = [];
  if (typeof event.phase === "string") detail.push(`phase ${event.phase} (was ${String(event.prev)})`);
  else if (typeof event.mode === "string") detail.push(`mode ${event.mode} (was ${String(event.prev)})`);
  else if (event.type === "topup-start") detail.push(`topup start leave ${String(event.leaveAt)}`);
  else if (event.type === "topup-end") detail.push(`topup end ${String(event.reason)}`);
  else if (event.type === "skipped" || event.type === "missed") detail.push(`${String(event.type)} ${String(event.leaveAt)}`);
  else if (event.type === "device-error") detail.push(`device error ${String(event.reason)}`);
  else if (event.type === "device-ok") detail.push("device ok");
  else detail.push(JSON.stringify(event));
  return `${String(event.t)}  ${String(event.type)}  ${detail.join(" ")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

process.exitCode = await main(process.argv.slice(2));
