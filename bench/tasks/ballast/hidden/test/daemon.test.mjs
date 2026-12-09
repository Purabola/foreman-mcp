// Starting, stopping and restarting a daemon, against a fake daemon written
// here. No Ballast build is involved: these checks cover the helper's own
// contract (ready probe, exit codes, cleanup, restart).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { connect, status } from "../lib/client.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { T0, tmpDir } from "../lib/env.mjs";

const FAKE_DAEMON = [
  'import net from "node:net";',
  'import fs from "node:fs";',
  "const argv = process.argv.slice(2);",
  'const flag = (name) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : undefined; };',
  'const socket = flag("--socket");',
  'const stateDir = flag("--state");',
  'const readyAfter = Number(flag("--fake-ready-after") ?? 0);',
  'const exitAtOnce = flag("--fake-exit-at-once");',
  'const ignoreSigterm = argv.includes("--ignore-sigterm");',
  "if (exitAtOnce !== undefined) {",
  '  process.stderr.write("fake daemon refuses to start\\n");',
  "  process.exit(Number(exitAtOnce));",
  "}",
  "const startedAt = Date.now();",
  "const send = (conn, value) => conn.write(JSON.stringify(value) + \"\\n\");",
  "const server = net.createServer((conn) => {",
  "  conn.setEncoding(\"utf8\");",
  "  let buffer = \"\";",
  "  conn.on(\"error\", () => {});",
  "  conn.on(\"data\", (chunk) => {",
  "    buffer += chunk;",
  "    let index;",
  "    while ((index = buffer.indexOf(\"\\n\")) >= 0) {",
  "      const line = buffer.slice(0, index);",
  "      buffer = buffer.slice(index + 1);",
  "      let request;",
  "      try { request = JSON.parse(line); } catch { send(conn, { id: null, ok: false }); continue; }",
  '      const phase = Date.now() - startedAt >= readyAfter ? "holding" : "starting";',
  '      send(conn, { id: request.id ?? null, ok: true, result: { phase, mode: "hold", clock: flag("--test-clock") ?? null, pid: process.pid } });',
  "    }",
  "  });",
  "});",
  'fs.mkdirSync(stateDir, { recursive: true });',
  'fs.writeFileSync(stateDir + "/state.json", "{\\"mode\\":\\"hold\\"}");',
  'server.listen(socket, () => process.stderr.write("fake daemon listening\\n"));',
  "process.on(\"SIGTERM\", () => {",
  "  if (ignoreSigterm) return;",
  "  try { fs.unlinkSync(socket); } catch {}",
  "  server.close();",
  "  process.exit(0);",
  "});",
  "process.on(\"SIGINT\", () => process.exit(0));",
  "",
].join("\n");

function makeFakeWs(t, source = FAKE_DAEMON) {
  const dir = tmpDir();
  fs.mkdirSync(join(dir, "dist"), { recursive: true });
  fs.writeFileSync(join(dir, "dist", "daemon.js"), source);
  const previous = process.env.BALLAST_WS;
  process.env.BALLAST_WS = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BALLAST_WS;
    else process.env.BALLAST_WS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("daemon: the default clock is T0 and startDaemon waits until the phase leaves starting", async (t) => {
  makeFakeWs(t);
  const deviceSocket = join(tmpDir(), "dev.sock");
  const startedAt = Date.now();
  const daemon = await startDaemon({ device: deviceSocket, args: ["--fake-ready-after", "250"] });
  track(t, daemon);
  const readyAfter = Date.now() - startedAt;

  assert.ok(readyAfter >= 200, `startDaemon returned before the phase left starting (${readyAfter} ms)`);
  assert.equal(daemon.exitInfo, null);

  const client = await connect(daemon.socket);
  t.after(() => client.close());
  const state = await status(client);
  assert.equal(state.phase, "holding");
  assert.equal(state.clock, String(T0));
  assert.equal(state.pid, daemon.proc.pid);
});

test("daemon: clock null means no --test-clock, and extra args reach the daemon", async (t) => {
  makeFakeWs(t);
  const daemon = await startDaemon({ device: join(tmpDir(), "dev.sock"), clock: null });
  track(t, daemon);

  const client = await connect(daemon.socket);
  t.after(() => client.close());
  assert.equal((await status(client)).clock, null);
});

test("daemon: stop sends SIGTERM, reports code 0 and the real time to exit", async (t) => {
  makeFakeWs(t);
  const daemon = await startDaemon({ device: join(tmpDir(), "dev.sock") });

  const result = await daemon.stop();
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.ok(result.ms >= 0 && result.ms < 2000, `stop took ${result.ms} ms`);
  assert.equal(daemon.exitInfo.code, 0);
});

test("daemon: stop escalates to SIGKILL when SIGTERM is ignored", async (t) => {
  makeFakeWs(t);
  const daemon = await startDaemon({ device: join(tmpDir(), "dev.sock"), args: ["--ignore-sigterm"] });

  const result = await daemon.stop("SIGTERM", 250);
  assert.equal(result.signal, "SIGKILL");
  assert.ok(result.ms >= 250, `the grace period was ignored (${result.ms} ms)`);
});

test("daemon: kill9 and the exited promise", async (t) => {
  makeFakeWs(t);
  const daemon = await startDaemon({ device: join(tmpDir(), "dev.sock") });

  daemon.kill9();
  const info = await daemon.exited;
  assert.equal(info.signal, "SIGKILL");
  assert.equal(info.code, null);
  assert.ok(info.ms >= 0);
  assert.equal((await daemon.stop()).code, null);
});

test("daemon: restart starts a new process on the same socket and state directory", async (t) => {
  makeFakeWs(t);
  const first = await startDaemon({ device: join(tmpDir(), "dev.sock") });
  const socket = first.socket;
  const stateDir = first.stateDir;
  const firstPid = first.proc.pid;

  const second = await first.restart();
  track(t, second);
  assert.notEqual(second.proc.pid, firstPid);
  assert.equal(second.socket, socket);
  assert.equal(second.stateDir, stateDir);
  assert.equal(first.exitInfo.code, 0);

  const client = await connect(second.socket);
  t.after(() => client.close());
  assert.equal((await status(client)).phase, "holding");
});

test("daemon: a build that exits at once fails readiness with its stderr", async (t) => {
  makeFakeWs(t);
  await assert.rejects(startDaemon({ device: join(tmpDir(), "dev.sock"), args: ["--fake-exit-at-once", "3"] }), (error) => {
    assert.match(error.message, /exited before it was ready \(code 3/);
    assert.match(error.message, /fake daemon refuses to start/);
    return true;
  });
});

test("daemon: a workspace without dist/daemon.js gives a readable error", async (t) => {
  const dir = tmpDir();
  const previous = process.env.BALLAST_WS;
  process.env.BALLAST_WS = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BALLAST_WS;
    else process.env.BALLAST_WS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await assert.rejects(startDaemon({ device: join(tmpDir(), "dev.sock") }), /daemon\.js|MODULE_NOT_FOUND/);
});

test("daemon: waitReady false returns without probing", async (t) => {
  makeFakeWs(t);
  const startedAt = Date.now();
  const daemon = await startDaemon({ device: join(tmpDir(), "dev.sock"), waitReady: false });
  track(t, daemon);
  assert.ok(Date.now() - startedAt < 1000);
  assert.ok(daemon.proc.pid > 0);
});

test("daemon: track stops what the test started when the test ends", async (t) => {
  makeFakeWs(t);
  let trackedPid = null;
  await t.test("inner test starts a daemon and tracks it", async (inner) => {
    const daemon = await startDaemon({ device: join(tmpDir(), "dev.sock") });
    track(inner, daemon);
    trackedPid = daemon.proc.pid;
  });
  assert.equal(typeof trackedPid, "number");
  assert.throws(() => process.kill(trackedPid, 0), /ESRCH/);
});

test("daemon: invalid arguments throw before spawning", async () => {
  await assert.rejects(startDaemon({}), /needs \{device/);
  await assert.rejects(startDaemon({ device: "", }), /needs \{device/);
  await assert.rejects(startDaemon({ device: "/tmp/x.sock", clock: 1.5 }), /clock must be an integer/);
  await assert.rejects(startDaemon({ device: "/tmp/x.sock", args: "nope" }), /args must be an array/);
  assert.throws(() => track({}, {}), /needs a node:test context/);
});
