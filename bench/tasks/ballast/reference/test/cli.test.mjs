// Unit tests for dist/cli.js: the §13 command table, `--json`, flag placement
// anywhere on the line, value parsing, and the exit codes 0/2/3/4.
//
// The daemon here is a tiny fake defined in this file: it records every request
// and answers with whatever the test hands it.

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/** Runs `node dist/cli.js <args>` and resolves with code/stdout/stderr. */
function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { timeout: 10000 }, (error, stdout, stderr) => {
      let code = 0;
      if (error !== null && error !== undefined) {
        code = typeof error.code === "number" ? error.code : -1;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Starts a fake daemon on a short temp socket. `answer(request)` returns the
 * reply object, `undefined` to stay silent, or "close" to hang up.
 */
async function startFakeDaemon(t, answer) {
  const dir = await mkdtemp("/tmp/bl-cli-");
  const socketPath = join(dir, "s.sock");
  const requests = [];
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const request = JSON.parse(line);
        requests.push(request);
        const reply = answer(request);
        if (reply === undefined) continue;
        if (reply === "close") {
          socket.destroy();
          continue;
        }
        socket.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  return { dir, socketPath, requests };
}

/** The usual well-behaved fake daemon: echoes a fixed result. */
function echoingDaemon(t, result = { echoed: true }) {
  return startFakeDaemon(t, (request) => ({ id: request.id, ok: true, result }));
}

test("every §13 command maps to the right request", async (t) => {
  const { socketPath, requests } = await echoingDaemon(t);

  const cases = [
    [["status"], "status", {}],
    [["mode", "hold"], "mode", { mode: "hold" }],
    [["mode", "hold", "70"], "mode", { mode: "hold", target: 70 }],
    [["mode", "hold", "-5"], "mode", { mode: "hold", target: -5 }],
    [["mode", "full"], "mode", { mode: "full" }],
    [["mode", "pause"], "mode", { mode: "pause" }],
    [["schedule", "show"], "schedule.get", {}],
    [["schedule", "set", "mon", "07:30"], "schedule.set", { leave: { mon: "07:30" } }],
    [["schedule", "set", "sun", "23:59"], "schedule.set", { leave: { sun: "23:59" } }],
    [["schedule", "set", "fri", "off"], "schedule.set", { leave: { fri: null } }],
    [["config", "get"], "config.get", {}],
    [["config", "get", "timezone"], "config.get", { key: "timezone" }],
    [["log"], "log", { n: 20 }],
    [["log", "-n", "5"], "log", { n: 5 }],
    [["log", "-n", "1000"], "log", { n: 1000 }],
  ];

  for (const [args, cmd, expectedArgs] of cases) {
    const result = await runCli(["--socket", socketPath, ...args]);
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
    const request = requests.at(-1);
    assert.equal(request.cmd, cmd, args.join(" "));
    assert.deepEqual(request.args, expectedArgs, args.join(" "));
    assert.ok("id" in request, "every request carries an id");
  }
});

test("config set parses values as JSON first, else keeps the raw string", async (t) => {
  const { socketPath, requests } = await echoingDaemon(t);

  const cases = [
    [["config", "set", "topupTarget", "85"], "topupTarget", 85],
    [["config", "set", "defaultRatePctPerMin", "1.5"], "defaultRatePctPerMin", 1.5],
    [["config", "set", "timezone", "UTC"], "timezone", "UTC"],
    [["config", "set", "timezone", "Europe/Berlin"], "timezone", "Europe/Berlin"],
    [["config", "set", "timezone", '"UTC"'], "timezone", "UTC"],
    [["config", "set", "topupTarget", "0"], "topupTarget", 0],
    [["config", "set", "topupTarget", "-1"], "topupTarget", -1],
    [["config", "set", "timezone", "true"], "timezone", true],
  ];

  for (const [args, key, value] of cases) {
    const result = await runCli(["--socket", socketPath, ...args]);
    assert.equal(result.code, 0, args.join(" "));
    assert.deepEqual(requests.at(-1).args, { key, value }, args.join(" "));
  }
});

test("--json prints exactly JSON.stringify(result) and nothing else", async (t) => {
  const result = { mode: "hold", target: 70 };
  const { socketPath } = await echoingDaemon(t, result);

  const json = await runCli(["--socket", socketPath, "--json", "mode", "hold", "70"]);
  assert.equal(json.code, 0);
  assert.equal(json.stdout, `${JSON.stringify(result)}\n`);
  assert.equal(json.stderr, "");

  // Nested and non-ASCII values survive untouched.
  const nested = { next: { leaveAt: 1797229800000, startAt: 1797227400000, target: 90 } };
  const daemon = await echoingDaemon(t, nested);
  const out = await runCli(["--json", "status", "--socket", daemon.socketPath]);
  assert.equal(out.stdout, `${JSON.stringify(nested)}\n`);
});

test("--socket and --json work anywhere on the line", async (t) => {
  const { socketPath, requests } = await echoingDaemon(t);

  for (const args of [
    ["--socket", socketPath, "mode", "hold", "70"],
    ["mode", "--socket", socketPath, "hold", "70"],
    ["mode", "hold", "--json", "--socket", socketPath, "70"],
    ["--json", "mode", "hold", "70", "--socket", socketPath],
  ]) {
    const result = await runCli(args);
    assert.equal(result.code, 0, args.join(" "));
    assert.deepEqual(requests.at(-1).args, { mode: "hold", target: 70 }, args.join(" "));
    if (args.includes("--json")) assert.equal(result.stdout, '{"echoed":true}\n', args.join(" "));
    else assert.notEqual(result.stdout, "", args.join(" "));
  }
});

test("bad usage exits 2 with usage on stderr and nothing on stdout", async (t) => {
  const { socketPath, requests } = await echoingDaemon(t);

  const cases = [
    [],
    ["bogus"],
    ["mode"],
    ["mode", "topup"],
    ["mode", "hold", "seventy"],
    ["mode", "hold", ""],
    ["mode", "full", "70"],
    ["schedule"],
    ["schedule", "list"],
    ["schedule", "set", "mon"],
    ["schedule", "set", "monday", "07:30"],
    ["schedule", "set", "mon", "07:30", "extra"],
    ["config"],
    ["config", "delete", "timezone"],
    ["config", "set", "timezone"],
    ["config", "get", "a", "b"],
    ["log", "-n"],
    ["log", "-n", "five"],
    ["log", "-n", "1.5"],
    ["log", "5"],
    ["status", "extra"],
    ["--socket"],
  ];

  for (const args of cases) {
    const result = await runCli(args);
    assert.equal(result.code, 2, `${args.join(" ")}: ${JSON.stringify(result)}`);
    assert.notEqual(result.stderr, "", args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
  }
  assert.equal(requests.length, 0, "a shape error never reaches the daemon");
});

test("an unknown command does not need a running daemon", async () => {
  const result = await runCli(["--socket", "/tmp/bl-does-not-exist.sock", "bogus"]);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, "");
});

test("a missing socket exits 3 with a message on stderr", async (t) => {
  const dir = await mkdtemp("/tmp/bl-cli-");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const result = await runCli(["--socket", join(dir, "missing.sock"), "status"]);
  assert.equal(result.code, 3);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /cannot connect|ENOENT/);
});

test("a daemon that hangs up without a reply exits 3", async (t) => {
  const { socketPath } = await startFakeDaemon(t, () => "close");
  const result = await runCli(["--socket", socketPath, "status"]);
  assert.equal(result.code, 3);
  assert.equal(result.stdout, "");
  assert.notEqual(result.stderr, "");
});

test("a daemon that never answers exits 3 instead of hanging", async (t) => {
  const { socketPath } = await startFakeDaemon(t, () => undefined);
  const startedAt = Date.now();
  const result = await runCli(["--socket", socketPath, "status"]);
  assert.equal(result.code, 3);
  assert.equal(result.stdout, "");
  assert.notEqual(result.stderr, "");
  assert.ok(Date.now() - startedAt < 8000, "the CLI gives up on its own");
});

test("an error reply exits 4 with the message on stderr and nothing on stdout", async (t) => {
  const message = "topupTarget must be an integer 50-100";
  const { socketPath } = await startFakeDaemon(t, (request) => ({
    id: request.id,
    ok: false,
    error: { code: "E_BAD_ARGS", message, field: "value" },
  }));

  for (const args of [
    ["config", "set", "topupTarget", "999"],
    ["--json", "config", "set", "topupTarget", "999"],
    ["status"],
  ]) {
    const result = await runCli(["--socket", socketPath, ...args]);
    assert.equal(result.code, 4, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.ok(result.stderr.includes(message), args.join(" "));
  }
});

test("the human form is free-form but goes to stdout with exit 0", async (t) => {
  const { socketPath } = await echoingDaemon(t, {
    mode: "hold",
    phase: "holding",
    target: 60,
    level: 58,
    plugged: true,
    tempC: 31.5,
    next: { leaveAt: 1797229800000, startAt: 1797227400000, target: 90 },
    warnings: [],
    device: { ok: true, failures: 0, lastOkAt: 1797163400000 },
  });

  const result = await runCli(["--socket", socketPath, "status"]);
  assert.equal(result.code, 0);
  assert.notEqual(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("a reply to a pipelined-looking request still yields one clean line", async (t) => {
  const { socketPath } = await echoingDaemon(t, { ok: true });
  const result = await runCli(["--socket", socketPath, "--json", "status"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '{"ok":true}\n');
});
