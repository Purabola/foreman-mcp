// done() refuses template text sent in place of the builder's report.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOREMAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-done-"));
const { doneFiller } = await import("../src/server.js");

test("template text is caught, real reports and generics are not", () => {
  for (const t of ["<ordered list of what the architect should check>", "<list risks here please>", "placeholder", "TBD", "..."]) {
    assert.ok(doneFiller(t), `caught: ${t}`);
  }
  for (const t of ["", "none", "Map<string, number> keys are sorted", "Array<Promise<void>> in run()", "tests pass: 12/12", "the <canvas> element"]) {
    assert.equal(doneFiller(t), "", `kept: ${t}`);
  }
});
