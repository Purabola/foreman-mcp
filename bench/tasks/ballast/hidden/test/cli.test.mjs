// The CLI helper, against fake cli.js files written here.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { runCli } from "../lib/cli.mjs";
import { tmpDir } from "../lib/env.mjs";

const ECHO_ARGS = [
  "const args = process.argv.slice(2);",
  "process.stdout.write(JSON.stringify(args) + \"\\n\");",
  "process.stderr.write(\"echo done\\n\");",
  "process.exit(0);",
  "",
].join("\n");

const EXIT_TWO = [
  "process.stderr.write(\"usage: cli <command>\\n\");",
  "process.exit(2);",
  "",
].join("\n");

const HANGS = ["setTimeout(() => {}, 60000);", ""].join("\n");

const THROWS = ['throw new Error("boom from cli");', ""].join("\n");

function makeFakeCli(t, source) {
  const dir = tmpDir();
  fs.mkdirSync(join(dir, "dist"), { recursive: true });
  fs.writeFileSync(join(dir, "dist", "cli.js"), source);
  const previous = process.env.BALLAST_WS;
  process.env.BALLAST_WS = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BALLAST_WS;
    else process.env.BALLAST_WS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("cli: runCli passes the arguments through and appends --socket", async (t) => {
  makeFakeCli(t, ECHO_ARGS);

  const result = await runCli(["status"], { socket: "/tmp/bl-x/d.sock" });
  assert.equal(result.code, 0);
  assert.equal(result.killed, false);
  assert.deepEqual(JSON.parse(result.stdout), ["status", "--socket", "/tmp/bl-x/d.sock"]);
  assert.match(result.stderr, /echo done/);
});

test("cli: without a socket no --socket flag is added, and numbers become strings", async (t) => {
  makeFakeCli(t, ECHO_ARGS);

  const result = await runCli(["log", "-n", 5]);
  assert.deepEqual(JSON.parse(result.stdout), ["log", "-n", "5"]);
});

test("cli: the exit code and stderr come back as they are", async (t) => {
  makeFakeCli(t, EXIT_TWO);

  const result = await runCli(["nonsense"]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /usage: cli/);
  assert.equal(result.stdout, "");
});

test("cli: a hanging CLI is killed after timeoutMs", async (t) => {
  makeFakeCli(t, HANGS);

  const startedAt = Date.now();
  const result = await runCli(["status"], { timeoutMs: 300 });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.code, -1);
  assert.equal(result.killed, true);
  assert.ok(elapsed < 5000, `the helper waited ${elapsed} ms`);
});

test("cli: a cli.js that throws exits non-zero with its stderr", async (t) => {
  makeFakeCli(t, THROWS);

  const result = await runCli(["status"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /boom from cli/);
});

test("cli: a workspace without dist/cli.js is a clear failure, not a hang", async (t) => {
  const dir = tmpDir();
  const previous = process.env.BALLAST_WS;
  process.env.BALLAST_WS = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BALLAST_WS;
    else process.env.BALLAST_WS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const result = await runCli(["status"], { timeoutMs: 3000 });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /cli\.js|MODULE_NOT_FOUND/);
});

test("cli: invalid arguments reject before spawning", async () => {
  await assert.rejects(runCli("status"), /needs an array of arguments/);
  await assert.rejects(runCli(["status"], { socket: 5 }), /socket must be a non-empty path string/);
});
