// Offline self-test for install.mjs: copies the suite to --dest and provides
// its dependencies, and replaces an existing copy on a second run.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const INSTALL_MJS = fileURLToPath(new URL("../install.mjs", import.meta.url));

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("install.mjs copies the suite and installs dependencies", async () => {
  const root = await mkdtemp(join(tmpdir(), "hidden-install-"));
  const dest = join(root, "hidden");

  const first = spawnSync(process.execPath, [INSTALL_MJS, "--dest", dest], {
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(first.status, 0, `install.mjs failed:\n${first.stderr}`);

  for (const file of [
    "run.mjs",
    "install.mjs",
    "playwright.config.mjs",
    "package.json",
    "package-lock.json",
    "tests/helpers.mjs",
    "tests/hook.spec.mjs",
    "tests/stretch.spec.mjs",
  ]) {
    assert.ok(await exists(join(dest, file)), `${file} must be installed`);
  }
  assert.ok(await exists(join(dest, "node_modules", "@playwright", "test", "cli.js")));
  assert.equal(await exists(join(dest, "test-results")), false);

  // A second run replaces the old copy instead of merging into it.
  await writeFile(join(dest, "stale.txt"), "old copy\n");
  const second = spawnSync(process.execPath, [INSTALL_MJS, "--dest", dest], {
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(second.status, 0, `second install failed:\n${second.stderr}`);
  assert.equal(await exists(join(dest, "stale.txt")), false);
  assert.ok(await exists(join(dest, "run.mjs")));
});
