// Visual review gate (src/review.js + hooks in src/core.js): task kinds,
// first-message blocks, missing screenshots, the critic loop and its limits.
// No model runs: FOREMAN_OPENCODE is a script that records each run's
// arguments and folder next to the task's exit file and exits.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-review-")));
const home = path.join(base, "home");
process.env.FOREMAN_HOME = home;
delete process.env.FOREMAN_MODEL;
delete process.env.FOREMAN_PARALLEL_SCOPE;
delete process.env.FOREMAN_MAX_PARALLEL;
process.env.FOREMAN_TEST_SLEEP = "0";

const cli = path.join(base, "fake-opencode.sh");
fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = "service" ]; then
  if [ "$2" = "status" ]; then echo "http://127.0.0.1:1"; fi
  exit 0
fi
if [ "$1" = "api" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$FOREMAN_EXIT.runs"
printf '\\036\\n' >> "$FOREMAN_EXIT.runs"
pwd >> "$FOREMAN_EXIT.cwd"
sleep "\${FOREMAN_TEST_SLEEP:-0}"
`);
fs.chmodSync(cli, 0o755);
process.env.FOREMAN_OPENCODE = cli;

const C = await import("../src/core.js");
const RV = await import("../src/review.js");
const ops = await import("../src/ops.js");
const R = await import("../src/rules.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(25); }
  assert.fail(`timed out waiting for ${label}`);
}
let n = 0;
function repo() {
  const dir = path.join(base, `p${n += 1}`);
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  return dir;
}

const runsOf = (id) => {
  try { return fs.readFileSync(path.join(C.taskDir(id), "exit.runs"), "utf8").split("\u001e\n").filter((r) => r.trim()); }
  catch { return []; }
};
// Run number k (1-based) of a task, once the fake CLI has written it.
async function runN(id, k) {
  await until(() => runsOf(id).length >= k, `run ${k} of ${id}`);
  return runsOf(id)[k - 1];
}
const exitDone = (id) => fs.existsSync(path.join(C.taskDir(id), "exit"));
function inboxFor(id) {
  return fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).map((f) => C.readJSON(path.join(C.INBOX, f))).filter((e) => e?.task === id);
}
const logLines = () => {
  try { return fs.readFileSync(C.LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
};
// A critic dir left by someone else: meta + spec, at the id startCritic wants.
function precreateCritic(cid, { parent, state, round = 1, attempt = 1, taskRound = 1, created = C.now() }) {
  const dir = C.taskDir(cid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.md"), "pre-existing critic spec\n");
  C.writeJSON(path.join(dir, "meta.json"), { id: cid, parent, round, attempt, taskRound, mode: "critic", agent: "critic",
    state, created, project: "", cwd: "", title: "pre-existing", session: "ses_pre", effort: "high", max_minutes: 4 });
  return dir;
}
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

async function startVisual(proj, extra = {}) {
  const id = C.createTask({ title: "pong screen", spec: "Draw the pong menu and game over screens.", files: ["a.txt"], project: proj,
    kind: "ui", review_states: ["menu", "game over"], ...extra });
  assert.equal(C.startTask(id), "started");
  await until(() => exitDone(id), "builder run to end");
  return id;
}

// The builder "calls done": screenshot files for `states` and a done.json.
async function builderDone(id, states = []) {
  await until(() => exitDone(id), `${id}'s run to end`);
  const m = C.meta(id);
  const artifacts = states.map((s) => {
    const rel = path.join(".foreman", "shots", `${RV.slugify(s)}.png`);
    fs.mkdirSync(path.dirname(path.join(m.cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(m.cwd, rel), PNG);
    return rel;
  });
  fs.writeFileSync(path.join(m.cwd, "work.txt"), `round ${Date.now()}\n`);
  C.writeJSON(path.join(C.taskDir(id), "done.json"), { summary: "built the screens", risks: "", artifacts });
  C.sweepExits();
}

async function criticSays(id, summary) {
  const cid = C.meta(id).review.activeCritic;
  assert.ok(cid, "a critic is active");
  await until(() => exitDone(cid), "critic run to end");
  if (summary !== null) C.writeJSON(path.join(C.taskDir(cid), "done.json"), { summary, risks: "", artifacts: [] });
  C.sweepExits();
  return cid;
}

test("kind fields: defaults, auto skills, review states, visual flag", () => {
  const proj = repo();
  const plain = C.meta(C.createTask({ title: "x", spec: "s", project: proj }));
  assert.equal(plain.kind, "other");
  assert.deepEqual(plain.skills, []);
  assert.equal(plain.visual_review, false);
  const ui = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "ui", skills: ["robustness"] }));
  assert.deepEqual(ui.skills, ["robustness", "ui-guidance"]);
  assert.deepEqual(ui.review_states, ["main screen"]);
  assert.equal(ui.visual_review, true);
  const render = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "render", skills: ["canvas-rendering"] }));
  assert.deepEqual(render.skills, ["canvas-rendering"]);
  assert.equal(render.visual_review, false, "render components get no critic by default");
  assert.deepEqual(render.review_states, ["main screen"], "render still screenshots its states");
  assert.equal(RV.needsShots(render), true);
  assert.equal(RV.isVisual(render), false);
  const renderOn = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "render", visual_review: true }));
  assert.equal(renderOn.visual_review, true, "render may ask for the loop");
  const uiOff = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "ui", visual_review: false }));
  assert.equal(uiOff.visual_review, false);
  assert.deepEqual(uiOff.review_states, []);
  const wiring = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "wiring", visual_review: true, review_states: ["menu", "play"] }));
  assert.equal(wiring.visual_review, true, "any build task may set visual_review");
  assert.deepEqual(wiring.review_states, ["menu", "play"]);
  assert.equal(RV.isVisual(wiring), true);
  const logic = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "logic" }));
  assert.equal(logic.visual_review, false);
  assert.deepEqual(logic.review_states, []);
  assert.equal(RV.needsShots(logic), false);
  const iface = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "interface" }));
  assert.equal(iface.kind, "interface");
  assert.equal(iface.effort, "low", "interface tasks default to low effort");
  assert.equal(iface.visual_review, false);
  assert.equal(C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "interface", effort: "high" })).effort, "high");
  const scout = C.meta(C.createTask({ title: "x", spec: "s", project: proj, kind: "ui", mode: "scout", visual_review: true }));
  assert.equal(scout.visual_review, false, "scouts never get the review");
  assert.throws(() => C.createTask({ title: "x", spec: "s", project: proj, kind: "css" }), /kind must be one of/);
});

test("the first message has the skills line, the checklist block and the screenshot section, after the rules", async () => {
  const proj = repo();
  R.writeRules(proj, "- Use tabs.");
  const id = await startVisual(proj, { skills: ["robustness"] });
  const first = runsOf(id)[0];
  assert.match(first, /Load these skills first with your skill tool: robustness, ui-guidance/);
  assert.match(first, /## Definition of done \(ui\)/);
  assert.match(first, /## Screenshots required/);
  assert.match(first, /- menu → \.foreman\/shots\/menu\.png/);
  assert.match(first, /- game over → \.foreman\/shots\/game-over\.png/);
  assert.match(first, /Playwright/);
  assert.match(first, /artifacts/);
  const at = (s) => first.indexOf(s);
  assert.ok(at("## Project rules") < at("Load these skills") && at("Load these skills") < at("## Definition of done")
    && at("## Definition of done") < at("## Screenshots required") && at("## Screenshots required") < at("SPEC:"), "order: rules, skills, checklist, screenshots, spec");
  assert.ok(fs.existsSync(path.join(C.meta(id).cwd, ".foreman", "shots")), "shots folder made in the worktree");
  assert.equal(sh(C.meta(id).cwd, "status", "--porcelain"), "", ".foreman/ is git-excluded in the worktree");

  const logic = C.createTask({ title: "l", spec: "Do logic.", project: proj, kind: "logic" });
  C.startTask(logic);
  await until(() => runsOf(logic).length, "logic run");
  assert.match(runsOf(logic)[0], /## Definition of done \(logic\)/);
  assert.doesNotMatch(runsOf(logic)[0], /Screenshots required|Load these skills/);
});

test("missing screenshots send the builder back twice, then surface without a critic", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu"]);
  let m = C.meta(id);
  assert.equal(m.state, "running", "sent back, not done");
  assert.equal(inboxFor(id).length, 0, "no DONE for the planner");
  assert.equal(m.review.shotRetries, 1);
  assert.match(await runN(id, 2), /Visual task: attach screenshots for: game over \(see Screenshots required\)/);
  // A file in .foreman/shots counts even when done's artifacts forget it.
  fs.rmSync(path.join(C.meta(id).cwd, ".foreman", "shots", "menu.png"));
  await builderDone(id, []);
  assert.equal(C.meta(id).review.shotRetries, 2);
  assert.match(await runN(id, 3), /attach screenshots for: menu, game over/);
  await builderDone(id, []);
  m = C.meta(id);
  assert.equal(m.state, "done");
  assert.equal(m.review.status, "surfaced");
  assert.equal(runsOf(id).length, 3, "only two reminders");
  assert.deepEqual(m.review.critics, [], "no critic ran");
  const ev = inboxFor(id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].summary, /^VISUAL REVIEW \(skipped: screenshots still missing for: menu, game over after 2 reminders\)/);
  assert.match(ev[0].summary, /Final check is yours/);
});

test("PASS in round 1 surfaces one VISUAL REVIEW event with the screenshot paths; the critic is not a builder", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const m = C.meta(id);
  assert.equal(m.state, "reviewing");
  assert.equal(m.review.round, 1);
  assert.equal(inboxFor(id).length, 0, "no DONE while the critic runs");
  const cid = m.review.activeCritic;
  const cm = C.meta(cid);
  assert.equal(cm.mode, "critic");
  assert.equal(cm.max_minutes, 4);
  assert.ok(!C.allTasks().some((t) => t.id === cid), "critic is not in the task list");
  assert.equal(C.runningBuilds(), 0, "critic is not counted as a build");
  await until(() => runsOf(cid).length, "critic run");
  const run = runsOf(cid)[0];
  assert.match(run, /--agent critic/);
  assert.ok(run.includes(`-m ${C.builderModel(Date.now(), "high")} `), "critic runs the router's model at #high");
  assert.match(run, /round 1 of 3/);
  assert.match(run, /## Definition of done \(ui\)/);
  assert.match(run, /On-screen guidance missing/);
  assert.match(run, /Low contrast/);
  assert.ok(run.includes(`- menu: ${path.join(m.cwd, ".foreman/shots/menu.png")}`));
  assert.ok(run.includes(`- game over: ${path.join(m.cwd, ".foreman/shots/game-over.png")}`));
  assert.match(run, /VERDICT: PASS/);
  assert.ok(run.includes(RV.SCREENSHOTS_ONLY), "screenshots-only instruction");
  assert.match(run, /no running tests or the app, no reading source code/);
  assert.match(run, /You have no shell/);
  assert.doesNotMatch(run, /Acceptance test command/);
  assert.match(run, /Draw the pong menu and game over screens\./, "the spec is included");
  assert.equal(fs.readFileSync(path.join(C.taskDir(cid), "exit.cwd"), "utf8").trim(), fs.realpathSync(m.cwd), "critic runs in the builder's worktree");

  await criticSays(id, "VERDICT: PASS\n1. menu: controls text present and readable.\n2. game over: message clear.");
  const after = C.meta(id);
  assert.equal(after.state, "done");
  assert.equal(after.review.status, "surfaced");
  assert.equal(after.review.lastVerdict, "PASS");
  const ev = inboxFor(id);
  assert.equal(ev.length, 1, "exactly one DONE");
  assert.match(ev[0].summary, /^VISUAL REVIEW \(Flash: PASS after 1 round\)/);
  assert.ok(ev[0].summary.includes(path.join(m.cwd, ".foreman/shots/menu.png")));
  assert.match(ev[0].summary, /controls text present/);
  assert.match(ev[0].summary, /Final check is yours: open each screenshot \(Read the paths\) and compare against the spec before merging\./);
  C.sweepExits();
  assert.equal(inboxFor(id).length, 1, "a later sweep adds nothing");
  assert.equal(C.meta(cid).state, "done");
});

test("REVISE sends the issues to the builder and a second round passes", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  await criticSays(id, "VERDICT: REVISE\n1. Score text is grey on black — HUD top left — use white, 24px.\n2. No pause hint — menu — add 'P to pause'.");
  let m = C.meta(id);
  assert.equal(m.state, "running");
  assert.equal(m.review.status, "fixing");
  assert.equal(inboxFor(id).length, 0);
  const back = await runN(id, 2);
  assert.match(back, /Visual review round 1\/3 — the reviewer found:/);
  assert.match(back, /Score text is grey on black/);
  assert.match(back, /Fix them, retake the screenshots, and call done again\./);
  assert.doesNotMatch(back, /VERDICT/);

  await builderDone(id, ["menu", "game over"]);
  m = C.meta(id);
  assert.equal(m.state, "reviewing");
  assert.equal(m.review.round, 2);
  const c2 = m.review.activeCritic;
  await until(() => runsOf(c2).length, "second critic run");
  assert.match(runsOf(c2)[0], /round 2 of 3/);
  assert.match(runsOf(c2)[0], /Issues you raised in round 1/);
  assert.match(runsOf(c2)[0], /Score text is grey on black/);
  await criticSays(id, "VERDICT: PASS\n1. All fixed.");
  const ev = inboxFor(id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].summary, /^VISUAL REVIEW \(Flash: PASS after 2 rounds\)/);
  assert.match(ev[0].summary, /Review rounds: r1 REVISE, r2 PASS/);
  assert.deepEqual(C.meta(id).review.critics.length, 2);
});

test("three REVISE rounds surface 'still REVISE after 3 rounds'", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  for (let round = 1; round <= 3; round += 1) {
    await builderDone(id, ["menu", "game over"]);
    assert.equal(C.meta(id).review.round, round);
    await criticSays(id, `VERDICT: REVISE\n1. Ball blends into the background (round ${round}).`);
  }
  const m = C.meta(id);
  assert.equal(m.state, "done");
  assert.equal(runsOf(id).length, 3, "builder ran once plus two fix rounds");
  assert.equal(m.review.critics.length, 3);
  const ev = inboxFor(id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].summary, /^VISUAL REVIEW \(Flash: still REVISE after 3 rounds\)/);
  assert.match(ev[0].summary, /Ball blends into the background \(round 3\)/);
  assert.match(ev[0].summary, /Final check is yours/);
});

test("a crashed critic is retried once, then the planner is told it failed", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const c1 = await criticSays(id, null); // exits without done
  let m = C.meta(id);
  assert.equal(m.state, "reviewing");
  assert.notEqual(m.review.activeCritic, c1, "a new critic run");
  assert.equal(m.review.round, 1, "a retry is not a new round");
  assert.equal(inboxFor(id).length, 0);
  await criticSays(id, "Looks fine to me."); // done, but no VERDICT line
  m = C.meta(id);
  assert.equal(m.state, "done");
  const ev = inboxFor(id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].summary, /^VISUAL REVIEW \(critic failed in round 1: its done summary has no VERDICT line\)/);
  assert.match(ev[0].summary, /Final check is yours/);
});

test("a critic past its time limit is stopped and counts as a failed run", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  process.env.FOREMAN_TEST_SLEEP = "30";
  try {
    await builderDone(id, ["menu", "game over"]);
    const c1 = C.meta(id).review.activeCritic;
    await until(() => runsOf(c1).length, "critic started");
    assert.equal(exitDone(c1), false, "still running");
    C.setMeta(c1, { runStarted: new Date(Date.now() - 5 * 60_000).toISOString() });
    process.env.FOREMAN_TEST_SLEEP = "0";
    C.sweepExits();
    assert.match(C.meta(c1).stopReason, /time limit \(4 min\)/);
    const m = C.meta(id);
    assert.equal(m.state, "reviewing");
    assert.notEqual(m.review.activeCritic, c1, "retried");
    assert.match(m.review.history.at(-1).failed, /time limit/);
  } finally { process.env.FOREMAN_TEST_SLEEP = "0"; }
});

test("non-visual kinds and visual_review=false finish as before", async () => {
  const proj = repo();
  for (const extra of [{ kind: "logic" }, { kind: "ui", visual_review: false }]) {
    const id = C.createTask({ title: "plain", spec: "s", project: proj, ...extra });
    C.startTask(id);
    await builderDone(id, []);
    const m = C.meta(id);
    assert.equal(m.state, "done");
    assert.equal(m.review, null);
    assert.equal(runsOf(id).length, 1);
  }
});

test("a reply during the review cancels it and goes to the builder", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const cid = C.meta(id).review.activeCritic;
  await until(() => exitDone(cid), "critic ended");
  await assert.rejects(ops.merge({ taskIds: [id], by: "OPUS" }).then((t) => { if (/STOPPED/.test(t)) throw new Error(t); }), /visual review/);
  const out = await ops.reply({ task: id, text: "Make the title bigger.", by: "OPUS" });
  assert.match(out, /running again/);
  const m = C.meta(id);
  assert.equal(m.state, "running");
  assert.equal(m.review.status, "cancelled");
  assert.match(await runN(id, 2), /Make the title bigger\./);
  assert.equal(C.meta(cid).exitReported, true, "the critic was settled");
  // The next done goes straight to the planner.
  await builderDone(id, []);
  assert.equal(C.meta(id).state, "done");
  assert.equal(C.meta(id).review.status, "cancelled");
});

test("a render task gets the screenshot section but no critic", async () => {
  const proj = repo();
  const id = C.createTask({ title: "court renderer", spec: "Draw the court.", files: ["a.txt"], project: proj,
    kind: "render", review_states: ["court", "serve"] });
  assert.equal(C.startTask(id), "started");
  const first = await runN(id, 1);
  assert.match(first, /## Screenshots required/);
  assert.match(first, /- court → \.foreman\/shots\/court\.png/);
  assert.match(first, /- serve → \.foreman\/shots\/serve\.png/);
  assert.match(first, /The architect looks at your screenshots when it reviews your work; no automatic reviewer runs\./);
  assert.doesNotMatch(first, /A reviewer looks at your screenshots/);
  assert.ok(fs.existsSync(path.join(C.meta(id).cwd, ".foreman", "shots")), "shots folder made in the worktree");
  await builderDone(id, ["court", "serve"]);
  const m = C.meta(id);
  assert.equal(m.state, "done");
  assert.equal(m.review, null, "no review loop");
  assert.equal(runsOf(id).length, 1);
  assert.equal(RV.reviewPending(m), false);
  assert.equal(RV.reviewText(m), "");
});

test("a wiring task with visual_review: true runs the full loop, with the ui checklist for the critic", async () => {
  const proj = repo();
  const id = C.createTask({ title: "main.ts wiring", spec: "Assemble the game in main.ts.", files: ["a.txt"], project: proj,
    kind: "wiring", visual_review: true, review_states: ["menu", "playing"] });
  assert.equal(C.startTask(id), "started");
  const first = await runN(id, 1);
  assert.match(first, /## Definition of done \(wiring\)/);
  assert.match(first, /A reviewer looks at your screenshots before the architect sees your work/);
  assert.match(first, /- playing → \.foreman\/shots\/playing\.png/);
  await builderDone(id, ["menu"]);
  assert.match(await runN(id, 2), /attach screenshots for: playing/);
  await builderDone(id, ["menu", "playing"]);
  let m = C.meta(id);
  assert.equal(m.state, "reviewing");
  const c1 = m.review.activeCritic;
  const crun = await runN(c1, 1);
  assert.match(crun, /--agent critic/);
  assert.match(crun, /kind wiring/);
  assert.match(crun, /## Definition of done \(ui\)/, "the critic judges against the ui checklist");
  assert.ok(crun.includes(RV.SCREENSHOTS_ONLY));
  await criticSays(id, "VERDICT: REVISE\n1. No controls hint on the menu.");
  assert.match(await runN(id, 3), /No controls hint on the menu/);
  await builderDone(id, ["menu", "playing"]);
  await criticSays(id, "VERDICT: PASS\n1. menu: hint visible.\n2. playing: HUD readable.");
  m = C.meta(id);
  assert.equal(m.state, "done");
  const ev = inboxFor(id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].summary, /^VISUAL REVIEW \(Flash: PASS after 2 rounds\)/);
});

test("ui tasks run the loop by default", async () => {
  const proj = repo();
  const id = C.createTask({ title: "hud", spec: "Draw the HUD.", files: ["a.txt"], project: proj, kind: "ui" });
  assert.equal(C.meta(id).visual_review, true);
  C.startTask(id);
  await builderDone(id, ["main screen"]);
  assert.equal(C.meta(id).state, "reviewing");
  assert.ok(C.meta(id).review.activeCritic);
});

test("wiringGuard: assemblers may not wait on component builds without needs_merged", () => {
  const iface = { title: "types", kind: "interface", mode: "build" };
  const engine = { title: "engine", kind: "logic", mode: "build" };
  const renderer = { title: "renderer", kind: "render", mode: "build" };
  const other = { title: "assets", kind: "other", mode: "build" };
  const scout = { title: "read code", kind: "logic", mode: "scout" };
  const wiring = { title: "main.ts", kind: "wiring" };
  const msg = C.wiringGuard(wiring, [iface, engine, renderer]);
  assert.equal(msg, `"main.ts" waits for "engine" and "renderer" to be merged, so it cannot start until they finish. Build it in parallel against the shared interfaces instead: depend only on the interface task (kind "interface"), and let it import the modules by their agreed signatures. If it truly needs their merged code, set needs_merged: true.`);
  assert.equal(C.wiringGuard({ ...wiring, needs_merged: true }, [engine]), "");
  assert.equal(C.wiringGuard(wiring, [iface, other, scout]), "", "interface, other and scout deps are fine");
  assert.match(C.wiringGuard({ title: "menu", kind: "ui" }, [{ title: "hud", kind: "ui" }]), /"menu" waits for "hud"/);
  assert.match(C.wiringGuard({ title: "glue", kind: "other", visual_review: true }, [engine]), /"glue" waits for "engine"/);
  assert.equal(C.wiringGuard({ title: "glue", kind: "other" }, [engine]), "", "plain tasks may wait");
  assert.equal(C.wiringGuard({ title: "renderer2", kind: "render" }, [engine]), "", "render components may wait on logic");
  assert.equal(C.wiringGuard({ title: "s", kind: "wiring", mode: "scout" }, [engine]), "", "scouts are not guarded");
  assert.equal(C.wiringGuard(wiring, [null]), "", "unknown deps are left to the queue");
});

// Extremes for startCritic's id guard: a stale critic from an earlier reopen
// cycle (done, or even still "starting" but created before this cycle's
// builder run began) must never be silently reused — the task would sit in
// "reviewing" with no critic launched. A "starting" critic this cycle created
// for the same parent/round/attempt is reused and launched exactly once.

test("reopen regression: a reopened task's second review gets a fresh critic id and launches", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const oldCid = C.meta(id).review.activeCritic;
  assert.equal(oldCid, `crit_${id}_t1_r1_1`, "first-cycle critic id carries the task round");
  await criticSays(id, "VERDICT: PASS\n1. menu: fine.\n2. game over: fine.");
  assert.equal(C.meta(id).state, "done");
  const oldMeta = C.meta(oldCid);
  const oldSpec = fs.readFileSync(path.join(C.taskDir(oldCid), "spec.md"), "utf8");
  assert.equal(oldMeta.state, "done");

  // Reopen, as src/server.js does: builder round bumps, review resets to null.
  C.setMeta(id, { round: 2, review: null });
  assert.equal(C.startTask(id), "started");
  await builderDone(id, ["menu", "game over"]);
  const m = C.meta(id);
  assert.equal(m.state, "reviewing");
  const newCid = m.review.activeCritic;
  assert.equal(newCid, `crit_${id}_t2_r1_1`, "the reopened round's review starts at r1 but under a new task round");
  assert.notEqual(newCid, oldCid);
  await runN(newCid, 1); // the launch stub was hit for the new critic
  assert.match(runsOf(newCid)[0], /--agent critic/);
  assert.deepEqual(C.meta(oldCid), oldMeta, "the first cycle's critic dir is untouched");
  assert.equal(fs.readFileSync(path.join(C.taskDir(oldCid), "spec.md"), "utf8"), oldSpec);
  assert.equal(runsOf(oldCid).length, 1, "the old critic was not relaunched");

  await criticSays(id, "VERDICT: PASS\n1. menu: still fine.\n2. game over: still fine.");
  assert.equal(C.meta(id).state, "done");
  assert.equal(inboxFor(id).length, 2, "one surfaced DONE per cycle");
});

test("collision guard: a done critic already at the would-be id is skipped for a fresh _b1 id", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  const cid = `crit_${id}_t1_r1_1`;
  const oldDir = precreateCritic(cid, { parent: id, state: "done" });
  const oldMeta = C.meta(cid);

  await builderDone(id, ["menu", "game over"]);
  const m = C.meta(id);
  assert.equal(m.state, "reviewing");
  assert.equal(m.review.activeCritic, `${cid}_b1`, "a fresh id with the first free suffix");
  await runN(`${cid}_b1`, 1); // launched, not silently skipped
  assert.match(runsOf(`${cid}_b1`)[0], /--agent critic/);
  const collisions = logLines().filter((l) => l.to === id && l.kind === "review" && l.text.startsWith("critic id collision:"));
  assert.equal(collisions.length, 1);
  assert.equal(collisions[0].text, `critic id collision: ${cid} already used (state done); starting ${cid}_b1`);
  assert.deepEqual(C.meta(cid), oldMeta, "the colliding dir is untouched");
  assert.equal(fs.readFileSync(path.join(oldDir, "spec.md"), "utf8"), "pre-existing critic spec\n");
});

test("collision guard: a stale `starting` critic from before this cycle is not reused", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  const cid = `crit_${id}_t1_r1_1`;
  // Created before this builder run began (m.started), e.g. left by an
  // earlier cycle that never launched: state/parent/round/attempt all match.
  precreateCritic(cid, { parent: id, state: "starting", created: new Date(Date.parse(C.meta(id).started) - 60_000).toISOString() });

  await builderDone(id, ["menu", "game over"]);
  assert.equal(C.meta(id).review.activeCritic, `${cid}_b1`);
  await runN(`${cid}_b1`, 1);
  assert.equal(runsOf(cid).length, 0, "the stale critic was never launched");
  assert.match(logLines().find((l) => l.to === id && l.kind === "review")?.text || "", /critic id collision:/);
});

test("resume: a `starting` critic for this same parent/round/attempt is reused and launched once", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  const cid = `crit_${id}_t1_r1_1`;
  // Created after the builder run began (m.started), matching this review.
  const dir = precreateCritic(cid, { parent: id, state: "starting" });

  await builderDone(id, ["menu", "game over"]);
  const m = C.meta(id);
  assert.equal(m.state, "reviewing");
  assert.equal(m.review.activeCritic, cid, "the existing critic is reused, not suffixed");
  const run = await runN(cid, 1);
  assert.match(run, /--agent critic/, "launched with its own spec, not overwritten");
  assert.ok(run.includes("pre-existing critic spec"), "launched with its own spec, not overwritten");
  assert.equal(runsOf(cid).length, 1, "launched exactly once");
  assert.equal(logLines().filter((l) => l.to === id && l.text.startsWith("critic id collision:")).length, 0, "no collision logged");
  assert.equal(fs.readFileSync(path.join(dir, "spec.md"), "utf8"), "pre-existing critic spec\n");
});

// A review left "reviewing" with no critic (a process died between steps).
function stickReview(id, patch = {}) {
  const m = C.meta(id);
  const review = { ...m.review, activeCritic: null, ...patch, updatedAt: new Date(Date.now() - 2 * RV.STUCK_REVIEW_MS).toISOString() };
  C.setMeta(id, { state: "reviewing", review });
}

test("recovery: a review stuck with no active critic restarts the critic for its round", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const c1 = C.meta(id).review.activeCritic;
  await until(() => exitDone(c1), "first critic ended");
  C.setMeta(c1, { state: "stopped", exitReported: true });
  stickReview(id);
  C.sweepExits();
  const m = C.meta(id);
  assert.equal(m.state, "reviewing");
  const c2 = m.review.activeCritic;
  assert.ok(c2 && c2 !== c1, "a fresh critic is active");
  assert.equal(m.review.round, 1, "same round");
  assert.match(await runN(c2, 1), /--agent critic/);
  assert.ok(logLines().some((l) => l.to === id && /review stuck with no live critic/.test(l.text)));
});

test("recovery: a recent review is left alone; an old one whose active critic was settled restarts", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const c1 = C.meta(id).review.activeCritic;
  await until(() => exitDone(c1), "first critic ended");
  // Settled, but the parent never heard: recent, so not touched yet.
  C.setMeta(c1, { state: "stopped", exitReported: true });
  C.setMeta(id, { review: { ...C.meta(id).review, updatedAt: C.now() } });
  RV.recoverReviews();
  assert.equal(C.meta(id).review.activeCritic, c1, "a recent review is not restarted");
  stickReview(id, { activeCritic: c1 });
  RV.recoverReviews();
  assert.notEqual(C.meta(id).review.activeCritic, c1, "an old one is");
});

test("recovery: a review stuck while fixing sends the issues to the builder again", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const c1 = C.meta(id).review.activeCritic;
  await until(() => exitDone(c1), "first critic ended");
  C.setMeta(c1, { state: "done", exitReported: true });
  const before = runsOf(id).length;
  stickReview(id, { status: "fixing", lastIssues: "1. The score is unreadable." });
  RV.recoverReviews();
  assert.equal(C.meta(id).state, "running");
  assert.match(await runN(id, before + 1), /The score is unreadable\./);
});

test("cancelReview waits for the review lock and re-reads the task inside it", async () => {
  const proj = repo();
  const id = await startVisual(proj);
  await builderDone(id, ["menu", "game over"]);
  const lock = path.join(C.taskDir(id), "review.lock");
  assert.ok(C.takeLock(lock));
  const p = RV.cancelReview(id, "test", "stopped");
  await sleep(250);
  assert.equal(C.meta(id).state, "reviewing", "nothing changes while another process holds the lock");
  fs.rmSync(lock);
  assert.equal(await p, true);
  const m = C.meta(id);
  assert.equal(m.state, "stopped");
  assert.equal(m.review.status, "cancelled");
  // A second cancel finds nothing to cancel.
  assert.equal(await RV.cancelReview(id, "again"), false);
});
