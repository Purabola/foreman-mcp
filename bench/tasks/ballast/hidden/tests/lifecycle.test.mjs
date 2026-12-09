// Black-box checks for process lifecycle (SPEC.md §2, §4.1).
//
// Covered here: SIGTERM and SIGINT hand-back with exit 0 in under 2 s and no
// socket file left, a stale socket file from a killed listener, a second daemon
// on a live socket, bad flags, and the dependency rules from package.json.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { startDevice } from "../lib/device.mjs";
import { startDaemon, track } from "../lib/daemon.mjs";
import { connect, status } from "../lib/client.mjs";
import { daemonJs, sleep, tmpDir, wsDir } from "../lib/env.mjs";

/** The command pairs a device received from `from` on. */
function commandsSince(device, from) {
  return device.commands.slice(from).map((command) => [command.op, command.on]);
}

/** Spawn a node program and collect its exit code and output. */
function runNode(args, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => (stdout += chunk));
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    proc.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test("lifecycle: SIGTERM hands the device back, exits 0 in under 2 s and removes the socket", async (t) => {
  const device = await startDevice({ level: 50, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  const before = device.commands.length; // nothing to change: the phase is already charging

  const info = await daemon.stop("SIGTERM");
  assert.equal(info.code, 0, `expected exit code 0, got ${JSON.stringify(info)}; stderr=${daemon.stderr()}`);
  assert.ok(info.ms < 2000, `shutdown took ${info.ms} ms`);

  await device.waitFor((current) => current.commands.length >= before + 2, 1000);
  assert.deepEqual(
    commandsSince(device, before),
    [
      ["charge", true],
      ["adapter", true],
    ],
    "charge on, then adapter on, after the signal",
  );
  assert.equal(fs.existsSync(daemon.socket), false, "the daemon removes its own socket file");
});

test("lifecycle: SIGINT hands the device back and exits 0", async (t) => {
  const device = await startDevice({ level: 70, charging: true, adapter: true });
  const daemon = await startDaemon({ device });
  track(t, device, daemon);
  // Level 70 sails, so the daemon turns both controls off first.
  await device.waitFor((current) => current.commands.length >= 2, 2000);
  const before = device.commands.length;

  const info = await daemon.stop("SIGINT");
  assert.equal(info.code, 0, `expected exit code 0, got ${JSON.stringify(info)}; stderr=${daemon.stderr()}`);
  assert.ok(info.ms < 2000, `shutdown took ${info.ms} ms`);

  await device.waitFor((current) => current.commands.length >= before + 2, 1000);
  assert.deepEqual(commandsSince(device, before), [
    ["charge", true],
    ["adapter", true],
  ]);
  assert.equal(fs.existsSync(daemon.socket), false);
});

test("lifecycle: a stale socket file left by a killed listener is replaced", async (t) => {
  const dir = tmpDir();
  const socket = join(dir, "stale.sock");

  // A throwaway listener that is killed -9, so its socket file stays behind.
  const keeper = spawn(process.execPath, ["-e", "require('net').createServer(() => {}).listen(process.argv[1])", socket], {
    stdio: "ignore",
  });
  const keeperExited = new Promise((resolve) => keeper.on("exit", resolve));
  try {
    for (let tries = 0; tries < 100 && !fs.existsSync(socket); tries++) await sleep(20);
    assert.equal(fs.existsSync(socket), true, "the keeper listener created the socket file");
  } finally {
    keeper.kill("SIGKILL");
  }
  await keeperExited;
  await sleep(50);
  assert.equal(fs.existsSync(socket), true, "the socket file outlives the killed listener");

  const device = await startDevice();
  const daemon = await startDaemon({ device, socket, dir });
  track(t, device, daemon);
  const client = await connect(socket);
  track(t, client);

  const answered = await status(client);
  assert.equal(answered.mode, "hold");
  assert.equal(typeof answered.phase, "string");
});

test("lifecycle: a second daemon on the same socket exits 1 and leaves the first alone", async (t) => {
  const device = await startDevice({ level: 70 });
  const first = await startDaemon({ device });
  track(t, device, first);
  const client = await connect(first.socket);
  track(t, client);

  const second = await startDaemon({
    device,
    socket: first.socket,
    dir: first.dir,
    stateDir: join(first.dir, "state-second"),
    waitReady: false,
  });
  track(t, second);

  const exited = await Promise.race([second.exited, sleep(5000).then(() => null)]);
  assert.notEqual(exited, null, "the second daemon must exit instead of hanging");
  assert.equal(exited.code, 1, `expected exit code 1, got ${JSON.stringify(exited)}`);
  assert.ok(second.stderr().trim() !== "", "the second daemon explains itself on stderr");

  const answered = await status(client);
  assert.equal(typeof answered.phase, "string", "the first daemon still answers");
});

test("lifecycle: a missing or unknown flag exits 2", async (t) => {
  const dir = tmpDir();
  const device = await startDevice({ dir });
  track(t, device);

  const cases = [
    ["--socket", join(dir, "a.sock"), "--device", device.path],
    ["--socket", join(dir, "b.sock"), "--state", join(dir, "state"), "--device", device.path, "--bogus", "1"],
    [],
  ];
  for (const args of cases) {
    const result = await runNode([daemonJs(), ...args]);
    assert.equal(result.code, 2, `${args.join(" ") || "(no flags)"} must exit 2, got ${result.code}`);
    assert.ok(result.stderr.trim() !== "", "the daemon explains the bad flags on stderr");
    assert.equal(result.stdout, "");
  }
});

test("lifecycle: the workspace declares no runtime dependencies", async () => {
  const file = join(wsDir(), "package.json");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));

  const dependencies = parsed.dependencies ?? {};
  assert.equal(
    Object.keys(dependencies).length,
    0,
    `runtime dependencies are not allowed, found ${JSON.stringify(dependencies)}`,
  );

  const devDependencies = Object.keys(parsed.devDependencies ?? {});
  const allowed = new Set(["typescript", "@types/node"]);
  for (const name of devDependencies) {
    assert.ok(allowed.has(name), `devDependency ${name} is not allowed; only typescript and @types/node`);
  }
});
