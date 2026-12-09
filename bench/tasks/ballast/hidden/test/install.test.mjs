// install.mjs: copy the suite where grading runs it, idempotently.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installSuite } from "../install.mjs";
import { tmpDir } from "../lib/env.mjs";

const SUITE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function tempDest(t) {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("install: copies the suite without its own self-tests", (t) => {
  const dest = join(tempDest(t), "hidden-ballast");
  installSuite(dest);

  for (const name of ["run.mjs", "install.mjs", "package.json", "README.md", ".gitignore"]) {
    assert.ok(fs.existsSync(join(dest, name)), `${name} was not installed`);
  }
  for (const dir of ["lib", "tests"]) {
    assert.ok(fs.statSync(join(dest, dir)).isDirectory(), `${dir}/ was not installed`);
  }
  assert.ok(fs.existsSync(join(dest, "lib", "device.mjs")));
  assert.ok(fs.existsSync(join(dest, "tests", "protocol.example.mjs")));
  assert.equal(fs.existsSync(join(dest, "test")), false, "the suite's own tests must not be installed");
  assert.equal(fs.existsSync(join(dest, "node_modules")), false);
});

test("install: replaces an old copy instead of merging into it", (t) => {
  const dest = join(tempDest(t), "hidden-ballast");
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(join(dest, "leftover.txt"), "stale");
  fs.mkdirSync(join(dest, "test"), { recursive: true });

  installSuite(dest);
  assert.equal(fs.existsSync(join(dest, "leftover.txt")), false);
  assert.equal(fs.existsSync(join(dest, "test")), false);

  installSuite(dest);
  assert.ok(fs.existsSync(join(dest, "run.mjs")));
});

test("install: the installed package.json has no dependencies", (t) => {
  const dest = join(tempDest(t), "hidden-ballast");
  installSuite(dest);
  const pkg = JSON.parse(fs.readFileSync(join(dest, "package.json"), "utf8"));
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test("install: refuses the suite itself, /, the home directory and a parent", (t) => {
  assert.throws(() => installSuite(SUITE_DIR), /refusing to replace the suite itself/);
  assert.throws(() => installSuite("/"), /refusing to use \/ as the install destination/);
  assert.throws(() => installSuite(os.homedir()), /as the install destination/);
  assert.throws(() => installSuite(dirname(SUITE_DIR)), /refusing to install into a parent/);
  // The refusals must happen before anything is deleted.
  assert.ok(fs.existsSync(join(SUITE_DIR, "run.mjs")));
});

test("install: the installed copy runs on its own", (t) => {
  const dest = join(tempDest(t), "hidden-ballast");
  installSuite(dest);

  const ws = tempDest(t);
  const testsDir = join(tempDest(t), "tests");
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(join(testsDir, "protocol.test.mjs"), 'import test from "node:test";\ntest("protocol: installed copy", () => {});\n');
  const out = join(tempDest(t), "hidden.json");

  const result = spawnSync(
    process.execPath,
    [join(dest, "run.mjs"), "--ws", ws, "--out", out],
    { encoding: "utf8", env: { ...process.env, BALLAST_TESTS_DIR: testsDir } },
  );
  assert.equal(result.status, 0, result.stderr);
  const hidden = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(hidden.total, 1);
  assert.equal(hidden.tests[0].error, "build output missing");
});

test("install: --dest on the command line installs there", (t) => {
  const dest = join(tempDest(t), "cli-dest");
  const result = spawnSync(process.execPath, [join(SUITE_DIR, "install.mjs"), "--dest", dest], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /installed the hidden Ballast suite/);
  assert.ok(fs.existsSync(join(dest, "run.mjs")));

  const bad = spawnSync(process.execPath, [join(SUITE_DIR, "install.mjs"), "--dest"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /missing value for --dest/);
});
