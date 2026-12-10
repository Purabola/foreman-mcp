// Planner retrospectives (src/retro.js): asked once when a plan is complete,
// saved as markdown in ~/.foreman/reviews/.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-retro-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
process.env.FOREMAN_OPENCODE = "/bin/true";
const C = await import("../src/core.js");
const RT = await import("../src/retro.js");

const project = path.join(base, "Sorter");
fs.mkdirSync(project);
function task(id, meta) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", project, created: "2026-12-10T10:00:00.000Z", ...meta }));
}
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test("the review is asked once, only when every step is done and every task is merged", () => {
  C.writePlan(project, { goal: "Sort downloads", steps: [{ id: "s1", title: "Menu", status: "done" }, { id: "s2", title: "Watchdog", status: "doing" }] });
  task("ta", { state: "merged", plan_step: "s1" });
  task("tb", { state: "done", plan_step: "s2" });
  assert.equal(RT.planComplete(project), false, "a step is still doing");
  assert.equal(RT.retroPrompt(project), "");

  const plan = C.readPlan(project); plan.steps[1].status = "done"; C.writePlan(project, plan);
  assert.equal(RT.planComplete(project), false, "a task is done but not merged");

  task("tb", { state: "merged", plan_step: "s2" });
  task("tscout", { state: "running", mode: "scout" }); // a running scout does not hold the finish
  assert.equal(RT.planComplete(project), true);
  const first = RT.retroPrompt(project);
  assert.match(first, /PLAN COMPLETE/);
  assert.match(first, /retro\(builders, foreman, all_opus\)/);
  assert.equal(RT.retroPrompt(project), "", "asked once per plan");

  C.writePlan(project, { goal: "Next", steps: [{ id: "n1", title: "x", status: "done" }] });
  assert.equal(RT.planComplete(project), false, "a new plan with no merged task of its own is not complete");
});

test("writeRetro saves a markdown review with the run's facts, never overwriting one", () => {
  C.writePlan(project, { goal: "Sort downloads", steps: [{ id: "s1", title: "Menu", status: "done" }, { id: "s2", title: "Watchdog", status: "done" }] });
  const file = RT.writeRetro(project, { builders: "No loops.", foreman: "Smooth.", all_opus: "About 20 min slower." }, "ses_x");
  assert.equal(path.dirname(file), path.join(home, "reviews"));
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /^# Sorter: Sort downloads/);
  assert.match(text, /Tasks: 2 merged of 2/);
  assert.match(text, /Planner session: ses_x/);
  assert.match(text, /## Builders\nNo loops\./);
  assert.match(text, /## All-Opus estimate\nAbout 20 min slower\./);
  const second = RT.writeRetro(project, { builders: "b", foreman: "f", all_opus: "a" });
  assert.notEqual(second, file);
  assert.equal(C.readPlan(project).retroSaved, second);
});
