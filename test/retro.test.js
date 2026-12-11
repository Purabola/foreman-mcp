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
// A task in another project (its own plan timeline), same meta shape as task().
function taskFor(proj, id, meta) {
  const dir = path.join(home, "tasks", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, title: `task ${id}`, mode: "build", project: proj, created: "2026-12-10T10:00:00.000Z", ...meta }));
}
function projDir(name) { const d = path.join(base, name); fs.mkdirSync(d, { recursive: true }); return d; }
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

test("the second plan reusing step s1 counts only its own tasks, wall time ends at the last task", () => {
  const proj = projDir("TwoPlans");
  // An older plan's tasks, same step id s1, before the new plan started.
  taskFor(proj, "old1", { state: "merged", plan_step: "s1", created: "2026-12-10T09:00:00.000Z", updated: "2026-12-10T09:40:00.000Z" });
  taskFor(proj, "old2", { state: "merged", plan_step: "s1", created: "2026-12-10T09:10:00.000Z", updated: "2026-12-10T09:50:00.000Z" });
  // The new plan starts at 11:00; its first task is created exactly then (counts).
  C.writePlan(proj, { goal: "Second", startedAt: "2026-12-10T11:00:00.000Z", steps: [{ id: "s1", title: "Again", status: "done" }] });
  taskFor(proj, "new1", { state: "merged", plan_step: "s1", created: "2026-12-10T11:00:00.000Z", mergedAt: "2026-12-10T11:40:00.000Z" });
  taskFor(proj, "new2", { state: "merged", plan_step: "s1", created: "2026-12-10T11:10:00.000Z", updated: "2026-12-10T11:50:00.000Z" });
  const file = RT.writeRetro(proj, { builders: "b", foreman: "f", all_opus: "a" });
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /Tasks: 2 merged of 2/, "only the new plan's tasks are counted");
  assert.match(text, /Wall time since the first task: 50 min/, "wall time ends at the last task's end (11:50), not now");
});

test("wall time falls back to meta.json mtime when a task has no end field", () => {
  const proj = projDir("MtimePlan");
  C.writePlan(proj, { goal: "Mtime", startedAt: "2026-12-10T12:00:00.000Z", steps: [{ id: "s1", title: "x", status: "done" }] });
  taskFor(proj, "mt1", { state: "merged", plan_step: "s1", created: "2026-12-10T12:00:00.000Z" });
  const end = new Date("2026-12-10T12:30:00.000Z");
  fs.utimesSync(path.join(home, "tasks", "mt1", "meta.json"), end, end);
  const text = fs.readFileSync(RT.writeRetro(proj, { builders: "b", foreman: "f", all_opus: "a" }), "utf8");
  assert.match(text, /Wall time since the first task: 30 min/);
});

test("a plan without startedAt keeps the old behaviour: every matching task counts", () => {
  const proj = projDir("LegacyPlan");
  C.writePlan(proj, { goal: "Legacy", steps: [{ id: "s1", title: "x", status: "done" }] });
  taskFor(proj, "leg1", { state: "merged", plan_step: "s1", created: "2026-12-09T10:00:00.000Z", updated: "2026-12-09T10:40:00.000Z" });
  taskFor(proj, "leg2", { state: "merged", plan_step: "s1", created: "2026-12-09T10:10:00.000Z", updated: "2026-12-09T10:50:00.000Z" });
  const text = fs.readFileSync(RT.writeRetro(proj, { builders: "b", foreman: "f", all_opus: "a" }), "utf8");
  assert.match(text, /Tasks: 2 merged of 2/);
  assert.match(text, /Wall time since the first task: 50 min/);
});

test("planComplete uses this plan's tasks: an older plan does not trigger or block it", () => {
  const proj = projDir("FilteredPlan");
  C.writePlan(proj, { goal: "Filtered", startedAt: "2026-12-10T11:00:00.000Z", steps: [{ id: "s1", title: "x", status: "done" }] });
  // Only an older merged task with s1: does not trigger completion.
  taskFor(proj, "f_old", { state: "merged", plan_step: "s1", created: "2026-12-10T09:00:00.000Z" });
  assert.equal(RT.planComplete(proj), false, "an older plan's merged task does not trigger");
  assert.equal(RT.retroPrompt(proj), "");
  // An older still-open task does not block; this plan's own merged task completes it.
  taskFor(proj, "f_open_old", { state: "running", plan_step: "s1", created: "2026-12-10T09:30:00.000Z" });
  taskFor(proj, "f_new", { state: "merged", plan_step: "s1", created: "2026-12-10T11:05:00.000Z" });
  assert.equal(RT.planComplete(proj), true, "an older plan's open task does not block");
  // But an open task created after startedAt (even without this plan's step) still blocks.
  taskFor(proj, "f_open_new", { state: "running", plan_step: "other", created: "2026-12-10T11:20:00.000Z" });
  assert.equal(RT.planComplete(proj), false, "a still-open task of this plan's time blocks");
  taskFor(proj, "f_open_new", { state: "discarded", plan_step: "other", created: "2026-12-10T11:20:00.000Z" });
  assert.equal(RT.planComplete(proj), true);
  assert.match(RT.retroPrompt(proj), /PLAN COMPLETE/);
  assert.equal(RT.retroPrompt(proj), "", "asked once");
});

test("savePlan keeps startedAt and retro fields for the same goal, resets both for a new goal", () => {
  const proj = projDir("SavePlan");
  const first = RT.savePlan(proj, { goal: "G1", steps: [{ id: "s1", title: "x", status: "todo" }] });
  assert.ok(Number.isFinite(Date.parse(first.startedAt)), "a fresh plan records startedAt");
  // Pin a known startedAt and retro fields, as an older saved plan would have.
  C.writePlan(proj, { ...C.readPlan(proj), startedAt: "2026-01-01T00:00:00.000Z", retroAsked: "2026-01-02T00:00:00.000Z", retroSaved: "/tmp/old-review.md" });
  const again = RT.savePlan(proj, { goal: "G1", steps: [{ id: "s1", title: "x changed", status: "doing" }] });
  assert.equal(again.startedAt, "2026-01-01T00:00:00.000Z", "same goal keeps startedAt");
  assert.equal(again.retroAsked, "2026-01-02T00:00:00.000Z", "same goal keeps retroAsked");
  assert.equal(again.retroSaved, "/tmp/old-review.md", "same goal keeps retroSaved");
  const next = RT.savePlan(proj, { goal: "G2", steps: [{ id: "s1", title: "y", status: "todo" }] });
  assert.notEqual(next.startedAt, "2026-01-01T00:00:00.000Z", "a new goal gets a new startedAt");
  assert.ok(Date.parse(next.startedAt) > Date.parse("2026-01-01T00:00:00.000Z"));
  assert.equal(next.retroAsked, undefined, "a new goal clears retroAsked");
  assert.equal(next.retroSaved, undefined, "a new goal clears retroSaved");
});

test("savePlan on a legacy plan (no startedAt) with the same goal keeps it that way", () => {
  const proj = projDir("SaveLegacy");
  C.writePlan(proj, { goal: "Old", steps: [{ id: "s1", title: "x", status: "todo" }], retroAsked: "2026-01-02T00:00:00.000Z" });
  const saved = RT.savePlan(proj, { goal: "Old", steps: [{ id: "s1", title: "x2", status: "doing" }] });
  assert.equal(saved.startedAt, undefined, "no startedAt is invented for a continuing legacy plan");
  assert.equal(saved.retroAsked, "2026-01-02T00:00:00.000Z");
});
