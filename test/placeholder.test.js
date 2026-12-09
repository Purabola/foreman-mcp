// The placeholder guard is a warning, not a rejection: a spec that contains
// something like ${YYYYMMDD} on purpose (a run-id format) still starts its
// tasks, and the tool result says so. Nothing here starts a builder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOREMAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-placeholder-home-"));

const S = await import("../src/server.js");

test("a spec with a template marker produces a warning with the fix path", () => {
  const warning = S.placeholderWarning("task k1 spec", "Write the run id as ${YYYYMMDD}-a and ship it.");
  assert.equal(
    warning,
    "Warning: task k1 spec contains ${YYYYMMDD}, which looks like an unexpanded placeholder. " +
      "If it was meant literally, ignore this; otherwise send the fix with reply(task_id, ...).",
  );
});

test("the warning names the first marker of each form the guard knows", () => {
  const forms = [
    "@ACCEPTANCE_TEST@",
    "{{ plan_step }}",
    "<<RUN_ID>>",
    "${YYYYMMDD}",
  ];
  for (const marker of forms) {
    const warning = S.placeholderWarning("common_spec", `Prefix.\n${marker}\nSuffix.`);
    assert.equal(warning.includes(marker), true, `${marker} is named`);
    assert.equal(warning.startsWith("Warning: common_spec contains "), true, warning);
  }
});

test("a clean spec, a lower-case one and a bash variable are not placeholders", () => {
  assert.equal(S.placeholderWarning("task k1 spec", "Run `npm test` and report. Use ${task_id} as given."), "");
  assert.equal(S.placeholderWarning("task k1 spec", "Files under src/ and test/. Nothing else."), "");
  assert.equal(S.placeholderWarning("task k1 spec", "Replace ${YYYYMMDD} with the real date.").includes("${YYYYMMDD}"), true);
});
