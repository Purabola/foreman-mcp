// Offline self-tests for run.mjs: the JSON conversion and a real run against
// a deliberately broken build (a page with no window.__game).

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { toHidden } from "../run.mjs";

const RUN_MJS = fileURLToPath(new URL("../run.mjs", import.meta.url));

test("toHidden converts the Playwright JSON report", () => {
  const report = {
    suites: [
      {
        title: "hook.spec.mjs",
        file: "hook.spec.mjs",
        specs: [
          {
            title: "hook api",
            file: "hook.spec.mjs",
            tests: [{ results: [{ status: "passed", duration: 12 }] }],
          },
          {
            title: "menu difficulty",
            file: "hook.spec.mjs",
            tests: [{ results: [{ status: "failed", duration: 30, error: { message: "boom" } }] }],
          },
        ],
        suites: [],
      },
      {
        title: "stretch.spec.mjs",
        file: "stretch.spec.mjs",
        specs: [
          {
            title: "stretch mode toggles",
            file: "stretch.spec.mjs",
            tests: [{ results: [{ status: "skipped", duration: 0 }] }],
          },
        ],
        suites: [],
      },
    ],
  };

  const hidden = toHidden(report, { stretch: false, durationMs: 123.6 });

  assert.equal(hidden.total, 3);
  assert.equal(hidden.passed, 1);
  assert.equal(hidden.failed, 1);
  assert.equal(hidden.skipped, 1);
  assert.equal(hidden.passRate, 0.5); // skipped tests leave the denominator
  assert.equal(hidden.durationMs, 124);
  assert.equal(hidden.stretch, false);
  assert.deepEqual(
    hidden.tests.map((entry) => [entry.id, entry.status, entry.error]),
    [
      ["hook-hook-api", "passed", null],
      ["hook-menu-difficulty", "failed", "boom"],
      ["stretch-stretch-mode-toggles", "skipped", null],
    ],
  );
});

test("run.mjs reports failures and exits 0 for a build without the hook", async () => {
  const root = await mkdtemp(join(tmpdir(), "hidden-run-"));
  const dist = join(root, "dist");
  const out = join(root, "out", "hidden.json");
  await mkdir(dist, { recursive: true });
  await writeFile(
    join(dist, "index.html"),
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>broken</title></head>" +
      "<body><canvas id=\"court\" width=\"960\" height=\"540\"></canvas></body></html>",
  );

  const result = spawnSync(
    process.execPath,
    [RUN_MJS, "--dist", dist, "--out", out, "--grep", "hook api"],
    { encoding: "utf8", timeout: 180_000 },
  );

  assert.equal(result.status, 0, `run.mjs must exit 0 when tests fail:\n${result.stderr}`);
  const hidden = JSON.parse(await readFile(out, "utf8"));

  assert.equal(typeof hidden.total, "number");
  assert.ok(hidden.total >= 1, "the grep must select at least one test");
  assert.equal(hidden.passed, 0);
  assert.equal(hidden.failed, hidden.total);
  assert.equal(hidden.skipped, 0);
  assert.equal(hidden.passRate, 0);
  assert.equal(hidden.stretch, false);
  assert.equal(typeof hidden.durationMs, "number");
  assert.ok(Array.isArray(hidden.tests));

  for (const entry of hidden.tests) {
    assert.equal(entry.status, "failed", `${entry.id} must fail without the hook`);
    assert.match(entry.id, /^hook-/);
    assert.equal(typeof entry.title, "string");
    assert.equal(typeof entry.durationMs, "number");
    assert.equal(typeof entry.error, "string");
  }
});
