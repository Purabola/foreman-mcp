// Visual review gate for build tasks with visual_review (default: kind ui;
// set it on the task that assembles the runnable app, usually the wiring task).
// Kind render tasks without visual_review only attach screenshots (shotsOnly);
// their done goes straight to the planner.
//
// A visual task's `done` does not reach the planner at once. When its builder
// run ends (settleExit in core.js calls onBuilderDone):
//   1. Screenshots for every review state must exist (done's `artifacts`, or
//      .foreman/shots/<slug>.png in the worktree). Missing ones send the builder
//      back in its own session, at most MAX_SHOT_RETRIES times.
//   2. With all screenshots there, an adversarial critic runs: a child task in
//      $FOREMAN_HOME/critics/<id> (not tasks/, so it is never listed, counted
//      or scheduled as a builder), OpenCode `--agent critic` in the builder's
//      worktree, model builderModel(now, "high"), its own session, 4 minutes.
//      It judges the screenshots only: no shell, no tests, no source code.
//   3. The critic ends with done(summary="VERDICT: PASS|REVISE\n1. ...").
//      REVISE sends the issues to the builder and the loop repeats; PASS, or
//      REVISE after MAX_ROUNDS, surfaces ONE "done" inbox event to the planner.
//      A failed critic run (no verdict, crash, time limit) is retried once per
//      round, then surfaced with a note.
//
// State lives in the builder task's meta.review, so a restart loses nothing.
// Every step runs under tasks/<id>/review.lock and re-reads meta inside it, so
// sweeps from several processes do each step once.
//
// core.js imports this module and this module imports core.js. Only function
// declarations are exported and nothing here runs core code at load time, so
// the cycle is safe whichever module loads first.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as C from "./core.js";
import { checklistBlock } from "./checklists.js";

// Kinds whose visual_review defaults to true. Any build task may set it.
export const VISUAL_KINDS = ["ui"];
// Kinds that always attach screenshots, with or without the review loop.
export const SHOT_KINDS = ["render"];
export const MAX_ROUNDS = 3;
export const MAX_SHOT_RETRIES = 2;
export const CRITIC_MAX_MINUTES = 4;
export const CRITIC_PREFIX = "crit_";
export const SHOTS_DIR = path.join(".foreman", "shots");
export const FINAL_CHECK = "Final check is yours: open each screenshot (Read the paths) and compare against the spec before merging.";

// DeepSeek Flash's usual misses in visual work; the critic checks these first.
export const WEAK_SPOTS = [
  "On-screen guidance missing: no text telling the player/user the controls, what to do next, or what just happened (state changes such as scoring, pausing, game over without a message).",
  "Low contrast: text or key objects hard to read against the background (thin grey on dark, colour on similar colour).",
  "Flat, no depth: everything drawn as plain flat shapes with no shading, shadow, outline, layering or visual hierarchy.",
  "Objects blending into the background: the ball, player, cursor or the main action is not the most visible thing on screen.",
  "Edge-case crashes: blank or broken screens after resize, restart, rapid input, pause/resume, zero/empty values, or the last state of a flow.",
];

export function isCriticId(id) { return String(id).startsWith(CRITIC_PREFIX); }

export function slugify(state) {
  return String(state).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "state";
}

// True for a build task that gets the visual review loop at all.
export function isVisual(m) {
  return Boolean(m && m.mode === "build" && m.visual_review);
}

// True for a build task whose builder must take screenshots of review_states:
// every visual-review task, and every render task (screenshots for the
// planner, no critic).
export function needsShots(m) {
  return Boolean(m && m.mode === "build" && (m.visual_review || SHOT_KINDS.includes(m.kind)));
}

// The checklist the critic judges against: the task's own for ui/render, else
// the ui checklist (a wiring task's glue checklist says nothing about looks).
export const criticKind = (m) => (["ui", "render"].includes(m.kind) ? m.kind : "ui");

// True while this task's done must go through the review instead of straight
// to the planner. After the review surfaced (or the architect cancelled it by
// replying), later dones go to the planner as normal.
export function reviewPending(m) {
  return isVisual(m) && !["surfaced", "cancelled"].includes(m.review?.status);
}

const lockFile = (id) => path.join(C.taskDir(id), "review.lock");
function withLock(id, fn) {
  if (!C.takeLock(lockFile(id))) return { busy: true };
  try { return { value: fn() }; } finally { fs.rmSync(lockFile(id), { force: true }); }
}

const reviewOf = (m) => ({
  status: "building", round: 0, maxRounds: MAX_ROUNDS, shotRetries: 0, attempt: 0,
  activeCritic: null, critics: [], history: [], lastVerdict: null, lastIssues: "", shots: [],
  ...(m.review || {}),
});
// updatedAt lets recoverReviews tell a stuck review from one mid-step.
const setReview = (id, review, extra = {}) => { review.updatedAt = C.now(); return C.setMeta(id, { review, ...extra }); };
const logReview = (id, text, extra = {}) => C.log("FOREMAN", id, "review", text, extra);

// The screenshot for each review state: an artifact whose file name matches the
// state's slug, else .foreman/shots/<slug>.png in the worktree. Only files
// that exist count, and after a REVISE only files written since then: a
// screenshot left from an earlier round must not pass a fix nobody retook.
export function findShots(m, artifacts = []) {
  const since = Number(m.review?.revisedAt) || 0;
  const fresh = (f) => { try { return fs.statSync(f).mtimeMs > since; } catch { return false; } };
  const files = artifacts.map((a) => path.resolve(m.cwd || m.project, a)).filter((f) => fs.existsSync(f) && fresh(f));
  const stem = (f) => path.basename(f).replace(/\.[^.]+$/, "").toLowerCase();
  const found = [], missing = [];
  for (const state of m.review_states || []) {
    const slug = slugify(state);
    let file = files.find((f) => stem(f) === slug) || files.find((f) => stem(f).includes(slug));
    if (!file) {
      const own = path.join(m.cwd || m.project, SHOTS_DIR, `${slug}.png`);
      if (fs.existsSync(own) && fresh(own)) file = own;
    }
    if (file) found.push({ state, path: file }); else missing.push(state);
  }
  return { found, missing };
}

// "PASS" or "REVISE" from a critic's done summary, or null. The first
// non-empty line should be exactly "VERDICT: PASS|REVISE"; a VERDICT line
// further down (or wrapped in markdown) is accepted too.
export function parseVerdict(summary) {
  const lines = String(summary || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const re = /^[*_#>\s`]*VERDICT\s*:\s*[*_`]*\s*(PASS|REVISE)\b/i;
  for (const line of lines) { const v = re.exec(line); if (v) return v[1].toUpperCase(); }
  return null;
}

// The critic's issues: its summary without the verdict line.
export function issuesOf(summary) {
  return String(summary || "").split("\n").filter((l) => !/VERDICT\s*:/i.test(l)).join("\n").trim();
}

// ── the builder's run ended with done.json ──
// Called by settleExit for a task where reviewPending(m) holds. Always takes
// over the exit (returns true): the normal settle path must not run.
export function onBuilderDone(id) {
  withLock(id, () => {
    const m = C.meta(id);
    if (!m || m.state !== "running" || m.exitReported || !reviewPending(m)) return;
    const done = C.readJSON(path.join(C.taskDir(id), "done.json"), {});
    C.killTaskOrphans(m);
    const review = reviewOf(m);
    const { found, missing } = findShots(m, done.artifacts || []);
    review.shots = found;
    if (missing.length) {
      if (review.shotRetries >= MAX_SHOT_RETRIES) {
        review.history.push({ type: "shots", missing, at: C.now(), final: true });
        setReview(id, review);
        return surface(id, `VISUAL REVIEW (skipped: screenshots still missing for: ${missing.join(", ")} after ${MAX_SHOT_RETRIES} reminders)`,
          "No critic ran. Ask the builder for the screenshots or check the UI yourself.");
      }
      review.shotRetries += 1;
      review.status = "shots";
      review.history.push({ type: "shots", missing, at: C.now() });
      setReview(id, review);
      logReview(id, `screenshots missing for: ${missing.join(", ")}; sent back (${review.shotRetries}/${MAX_SHOT_RETRIES})`);
      return sendBack(id, `Visual task: attach screenshots for: ${missing.join(", ")} (see Screenshots required).\nSave each as ${SHOTS_DIR}/<state-slug>.png in your worktree (${missing.map((s) => `${SHOTS_DIR}/${slugify(s)}.png`).join(", ")}), open each with your read tool to check it, and call done again with every screenshot path in \`artifacts\`.`);
    }
    review.round += 1;
    review.attempt = 1;
    startCritic(id, review);
  });
  return true;
}

// Send the builder back into its own session with `text`.
function sendBack(id, text) {
  fs.rmSync(path.join(C.taskDir(id), "done.json"), { force: true });
  const queued = C.takeNotes(id);
  // A send-back starts a new run: its network retries count from zero (the
  // over-budget flag is reset by runBuilder).
  C.setMeta(id, { stopReason: null, autoRetries: 0 });
  try {
    C.runBuilder(id, `FOREMAN TASK ${id}\n${text}${queued ? `\n\n${queued}` : ""}\n\nCall \`done\` again when finished.`);
  } catch (e) {
    logReview(id, `could not restart the builder: ${String(e.message).slice(0, 300)}`);
    surface(id, "VISUAL REVIEW (interrupted: foreman could not restart the builder)", String(e.message).slice(0, 600));
  }
}

// Start critic run review.round / review.attempt for builder task `id` and put
// the task in "reviewing". Called under the task's lock.
function startCritic(id, review) {
  const m = C.meta(id);
  // The builder task's own round (reopen bumps it) is part of the critic id:
  // reopening resets review to null, so review.round restarts at 1 and a bare
  // _r<round>_<attempt> id would collide with the previous cycle's critic.
  const taskRound = m.round || 1;
  const baseCid = `${CRITIC_PREFIX}${id}_t${taskRound}_r${review.round}_${review.attempt}`;
  let cid = baseCid;
  fs.mkdirSync(path.dirname(C.taskDir(cid)), { recursive: true });
  let fresh = true;
  try { fs.mkdirSync(C.taskDir(cid)); } catch (e) { if (e.code !== "EEXIST") throw e; fresh = false; }
  if (!fresh) {
    // Defence in depth: reuse an existing dir only when it belongs to this
    // very review (created for it, not yet launched). Anything else is a
    // stale critic from an earlier cycle: never leave the task "reviewing"
    // with no critic launched under it — move to a fresh _b<n> id instead.
    const old = C.meta(cid);
    const cycleBegin = Date.parse(m.started || "") || 0;
    const created = Date.parse(old?.created || "") || 0;
    const reusable = Boolean(old && old.state === "starting" && old.parent === id
      && old.round === review.round && old.attempt === review.attempt
      && (old.taskRound ?? 1) === taskRound && created > 0 && created >= cycleBegin);
    if (!reusable) {
      let n = 1;
      while (fs.existsSync(C.taskDir(`${baseCid}_b${n}`))) n += 1;
      const newId = `${baseCid}_b${n}`;
      logReview(id, `critic id collision: ${cid} already used (state ${old?.state || "unknown"}); starting ${newId}`);
      cid = newId;
      fs.mkdirSync(C.taskDir(cid));
      fresh = true;
    }
  }
  const dir = C.taskDir(cid);
  const msg = criticMessage(m, review, cid);
  if (fresh) {
    fs.writeFileSync(path.join(dir, "spec.md"), msg);
    C.writeJSON(path.join(dir, "meta.json"), {
      id: cid, parent: id, round: review.round, attempt: review.attempt, taskRound, mode: "critic", agent: "critic",
      title: `visual review ${review.round}/${MAX_ROUNDS} of ${id}: ${m.title}`, project: m.project, cwd: m.cwd,
      files: [], depends_on: [], branch: null, base: null, effort: "high", max_minutes: CRITIC_MAX_MINUTES,
      session: "ses_foreman" + crypto.randomBytes(6).toString("hex"), created: C.now(), state: "starting",
    });
  }
  review.status = "critic";
  review.activeCritic = cid;
  if (!review.critics.includes(cid)) review.critics.push(cid);
  setReview(id, review, { state: "reviewing", exitReported: true, progress: `visual review (round ${review.round}/${MAX_ROUNDS})` });
  logReview(id, `critic ${cid} started (round ${review.round}/${MAX_ROUNDS}${review.attempt > 1 ? `, retry ${review.attempt - 1}` : ""}, ${review.shots.length} screenshot(s))`);
  if (fresh || C.meta(cid)?.state === "starting") launchCritic(cid);
}

function launchCritic(cid) {
  try { C.runBuilder(cid, fs.readFileSync(path.join(C.taskDir(cid), "spec.md"), "utf8")); }
  catch (e) {
    C.setMeta(cid, { state: "stopped", exitReported: true, exitCode: `start failed: ${String(e.message).slice(0, 200)}` });
    const c = C.meta(cid);
    criticFailed(c.parent, c, `could not start: ${String(e.message).slice(0, 200)}`);
  }
}

export const SCREENSHOTS_ONLY = "Judge the screenshots only: no running tests or the app, no reading source code. Open each screenshot, check the rubric, write the verdict.";

const DECISION_ITEM_MAX = 600;
const DECISIONS_MAX = 4000;

// What the planner already decided for task `id`: every note/reply sent to
// the builder (readNotes in core.js, delivered or not) and every answered
// question (questions/<qid>.json with its answers/<qid>.json). Oldest
// first; the section is "" when there is nothing to show. Read-only.
function plannerDecisionsBlock(id) {
  const items = [];
  let seq = 0;
  const notes = C.readNotes(id);
  if (Array.isArray(notes)) {
    for (const n of notes) {
      if (!n || !["note", "reply"].includes(n.kind) || !String(n.text || "").trim()) continue;
      const label = n.kind === "reply" ? "follow-up" : "note";
      items.push({ t: Date.parse(n.t || "") || 0, seq: seq++, line: `- ${label}: ${C.clip(String(n.text), DECISION_ITEM_MAX)}` });
    }
  }
  let qfiles = [];
  try { qfiles = fs.readdirSync(path.join(C.taskDir(id), "questions")).filter((f) => f.endsWith(".json")).sort(); } catch { qfiles = []; }
  for (const f of qfiles) {
    const q = C.readJSON(path.join(C.taskDir(id), "questions", f));
    const a = C.readJSON(path.join(C.taskDir(id), "answers", f));
    if (!q || typeof q !== "object" || !String(q.question || "").trim() || !a || !String(a.text || "").trim()) continue;
    const text = `Q: ${q.question}\nA: ${a.text}`;
    items.push({ t: Date.parse(a.t || q.t || "") || 0, seq: seq++, line: `- ${C.clip(text, DECISION_ITEM_MAX)}` });
  }
  if (!items.length) return "";
  items.sort((x, y) => x.t - y.t || x.seq - y.seq);
  const lines = items.map((i) => i.line);
  let clipped = false;
  const render = () => [
    "## Decisions the planner already made (do not flag these as defects; judge the screenshots against them)",
    ...(clipped ? ["(older decisions clipped)"] : []),
    ...lines,
  ].join("\n");
  // Over budget: drop the oldest items, keep the newest.
  while (lines.length && render().length > DECISIONS_MAX) { lines.shift(); clipped = true; }
  return lines.length ? render() : "";
}

export function criticMessage(m, review, cid) {
  const spec = fs.readFileSync(path.join(C.taskDir(m.id), "spec.md"), "utf8");
  const done = C.readJSON(path.join(C.taskDir(m.id), "done.json"), {});
  const last = [...review.history].reverse().find((h) => h.type === "critic" && h.verdict);
  return [
    `FOREMAN VISUAL REVIEW ${cid}`,
    `Your task_id is "${cid}". Pass it to foreman's done tool.`,
    `You review the screenshots of task ${m.id} (kind ${m.kind}): ${m.title}`,
    `This is round ${review.round} of ${MAX_ROUNDS}. You are an adversarial reviewer: assume something is wrong and find it. PASS only if every checklist item that shows on screen and every review state holds up.`,
    SCREENSHOTS_ONLY,
    "You have no shell. Do not open any file except the screenshot paths below. Do not edit, create or delete files.",
    m.skills?.length ? `Load these skills first with your skill tool: ${m.skills.join(", ")}` : "",
    "", "## Screenshots (open EVERY one with your read tool before you judge)",
    ...review.shots.map((s) => `- ${s.state}: ${s.path}`), "",
    "## Task spec (judge only what shows on screen)", spec.trim(), "",
    plannerDecisionsBlock(m.id),
    checklistBlock(m.project, criticKind(m)),
    "## Known weak spots of this builder (check these first)",
    ...WEAK_SPOTS.map((w) => `- ${w}`), "",
    "## The builder's own summary (claims to check against the screenshots, not facts)",
    C.clip(String(done.summary || "(none)"), 1500), "",
    last ? `## Issues you raised in round ${last.round} (check each one in the new screenshots: fixed or not?)\n${last.issues || "(none listed)"}\n` : "",
    "## Verdict",
    "Call foreman's done tool with task_id and a summary in this exact form:",
    "  first line exactly `VERDICT: PASS` or `VERDICT: REVISE`",
    "  then a numbered list of concrete issues, most important first: what is wrong, where (state, screen area), what to do.",
    "With REVISE, list only issues the builder can fix. With PASS, say in one line per state why it holds up.",
    "Do not REVISE for anything the planner decided above.",
  ].filter((l) => l !== "").join("\n");
}

// ── a critic run ended ──
// Called by settleExit for a critic task (mode "critic").
export function settleCritic(c) {
  if (!c?.parent) return;
  withLock(c.parent, () => {
    const cm = C.meta(c.id);
    if (!cm || cm.exitReported) return;
    const ef = path.join(C.taskDir(c.id), "exit");
    const code = fs.existsSync(ef) ? fs.readFileSync(ef, "utf8").trim() : "";
    const done = C.readJSON(path.join(C.taskDir(c.id), "done.json"));
    const verdict = done ? parseVerdict(done.summary) : null;
    C.setMeta(c.id, { state: done ? "done" : "stopped", exitReported: true, exitCode: code, verdict });
    const b = C.meta(cm.parent);
    if (!b || b.state !== "reviewing" || b.review?.activeCritic !== c.id) {
      logReview(cm.parent, `critic ${c.id} ended after its review was settled or cancelled; ignored`);
      return;
    }
    C.killOrphans(b.cwd); // the critic's leftovers; the builder is not running now
    if (!verdict) {
      const why = cm.stopReason ? cm.stopReason : done ? "its done summary has no VERDICT line" : `it ended (exit ${code}) without calling done`;
      return criticFailed(b.id, cm, why);
    }
    const review = reviewOf(b);
    const issues = issuesOf(done.summary);
    review.history.push({ type: "critic", round: review.round, attempt: review.attempt, critic: c.id, verdict, issues: C.clip(issues, 4000), at: C.now() });
    review.lastVerdict = verdict;
    review.lastIssues = C.clip(issues, 4000);
    review.lastNotes = C.clip(String(done.summary), 4000);
    review.activeCritic = null;
    logReview(b.id, `round ${review.round}/${MAX_ROUNDS}: VERDICT ${verdict}`);
    if (verdict === "PASS") {
      setReview(b.id, review);
      return surface(b.id, `VISUAL REVIEW (Flash: PASS after ${review.round} round${review.round > 1 ? "s" : ""})`);
    }
    if (review.round >= MAX_ROUNDS) {
      setReview(b.id, review);
      return surface(b.id, `VISUAL REVIEW (Flash: still REVISE after ${MAX_ROUNDS} rounds)`);
    }
    review.status = "fixing";
    review.revisedAt = Date.now();
    setReview(b.id, review, { progress: `fixing visual review round ${review.round}/${MAX_ROUNDS}` });
    sendBack(b.id, `Visual review round ${review.round}/${MAX_ROUNDS} — the reviewer found:\n${issues || "(no details given)"}\nFix them, retake the screenshots, and call done again.`);
  });
}

// A critic run failed: retry once per round, then surface with a note.
function criticFailed(id, c, why) {
  const b = C.meta(id);
  const review = reviewOf(b);
  review.history.push({ type: "critic", round: review.round, attempt: review.attempt, critic: c.id, verdict: null, failed: why, at: C.now() });
  review.activeCritic = null;
  logReview(id, `critic ${c.id} failed: ${why}`);
  if (review.attempt < 2) {
    review.attempt += 1;
    setReview(id, review);
    return startCritic(id, review);
  }
  setReview(id, review);
  surface(id, `VISUAL REVIEW (critic failed in round ${review.round}: ${why})`, "The critic did not give a verdict twice, so nobody reviewed the screenshots. Check them yourself.");
}

// Give the planner ONE done event for the builder task and finish the loop.
function surface(id, headline, extraNote = "") {
  const m = C.meta(id);
  const review = reviewOf(m);
  const done = C.readJSON(path.join(C.taskDir(id), "done.json"), {});
  const shots = review.shots.length ? review.shots : findShots(m, done.artifacts || []).found;
  const rounds = review.history.filter((h) => h.type === "critic" && h.verdict).map((h) => `r${h.round} ${h.verdict}`);
  const summary = [
    headline,
    done.summary || "(no builder summary)",
    "",
    shots.length ? `Screenshots:\n${shots.map((s) => `  ${s.state}: ${s.path}`).join("\n")}` : "Screenshots: none",
    rounds.length ? `Review rounds: ${rounds.join(", ")}` : "",
    review.lastNotes ? `Critic's last notes:\n${review.lastNotes}` : "",
    extraNote,
    FINAL_CHECK,
  ].filter(Boolean).join("\n");
  review.status = "surfaced";
  review.activeCritic = null;
  review.outcome = headline;
  setReview(id, review, { state: "done", exitReported: true, progress: headline.slice(0, 120) });
  const artifacts = [...new Set([...(done.artifacts || []), ...shots.map((s) => s.path)])];
  C.inbox(id, "done", { summary, risks: done.risks || "", artifacts, defaults: m.defaults || [], review: { outcome: headline, rounds } });
  C.log(id, "OPUS", "done", summary.slice(0, 2000));
  logReview(id, `surfaced: ${headline}`);
  C.releaseClaims(id);
}

// The architect took over (reply, stop or discard while the review runs):
// stop the critic and leave the task in `state`. Later dones skip the review.
export async function cancelReview(id, why, state = "done") {
  // Under the review lock, so a critic that settles at the same moment cannot
  // start a new round or surface after the architect took over. The lock is
  // held briefly by other processes; wait up to 5 s for it.
  let res = withLock(id, () => cancelLocked(id, why, state));
  for (let i = 0; res.busy && i < 50; i++) { await C.sleep(100); res = withLock(id, () => cancelLocked(id, why, state)); }
  if (res.busy) throw new Error(`${id}: its visual review is busy right now; try again in a moment`);
  const cid = res.value;
  if (cid === false) return false;
  // Stop the critic outside the lock: its settle step takes the lock itself.
  if (cid && C.meta(cid)?.state === "running") await C.stopTask(cid, `review cancelled: ${why}`, 1000);
  return true;
}

// The locked half of cancelReview: false when there is no review to cancel,
// else the critic that was active (or null).
function cancelLocked(id, why, state) {
  const m = C.meta(id);
  if (!m || m.state !== "reviewing") return false;
  const review = reviewOf(m);
  const cid = review.activeCritic;
  review.status = "cancelled";
  review.activeCritic = null;
  review.cancelled = why;
  setReview(id, review, { state });
  logReview(id, `review cancelled: ${why}`);
  return cid || null;
}

// How long a review may sit with no live critic before a sweep restarts it.
export const STUCK_REVIEW_MS = 30_000;
// When the review last changed: its updatedAt, else its last history entry,
// else the meta file's time.
function reviewTouched(m) {
  const at = Date.parse(m.review?.updatedAt || "") || Date.parse(m.review?.history?.at(-1)?.at || "");
  if (at) return at;
  try { return fs.statSync(path.join(C.taskDir(m.id), "meta.json")).mtimeMs; } catch { return Date.now(); }
}
// A "reviewing" task with no critic that can still settle it: none active,
// or the active one already ended and was settled (a crash in between).
function noLiveCritic(m) {
  const cid = m.review?.activeCritic;
  if (!cid) return true;
  const c = C.meta(cid);
  return Boolean(c && c.exitReported && c.state !== "running");
}

// Repair a review a crashed process left halfway: a task "reviewing" whose
// critic never started, whose critic files are gone, or that has no live
// critic at all. Called by sweepExits.
export function recoverReviews() {
  for (const m of C.allTasks()) {
    if (m.state !== "reviewing") continue;
    if (noLiveCritic(m)) {
      if (Date.now() - reviewTouched(m) > STUCK_REVIEW_MS) withLock(m.id, () => restartStuck(m.id));
      continue;
    }
    const cid = m.review.activeCritic;
    const c = C.meta(cid);
    if (c && !(c.state === "starting" && Date.now() - Date.parse(c.created) > 60_000)) continue;
    withLock(m.id, () => {
      const b = C.meta(m.id);
      if (b.state !== "reviewing" || b.review?.activeCritic !== cid) return;
      const cc = C.meta(cid);
      if (!cc) return criticFailed(b.id, { id: cid }, "its files are missing");
      if (cc.state === "starting") { logReview(b.id, `critic ${cid} never started; starting it now`); launchCritic(cid); }
    });
  }
}

// Called under the lock: re-check, then pick the review up where it stopped.
// A review stuck on "fixing" sends the builder its issues again; anything
// else restarts the critic for the current round and attempt.
function restartStuck(id) {
  const b = C.meta(id);
  if (!b || b.state !== "reviewing" || !noLiveCritic(b) || Date.now() - reviewTouched(b) <= STUCK_REVIEW_MS) return;
  const review = reviewOf(b);
  review.activeCritic = null;
  try {
    if (review.status === "fixing") {
      logReview(id, "review stuck with no critic while fixing; sending the issues to the builder again");
      setReview(id, review);
      return sendBack(id, `Visual review round ${review.round}/${MAX_ROUNDS} — the reviewer found:\n${review.lastIssues || "(no details given)"}\nFix them, retake the screenshots, and call done again.`);
    }
    review.round = Math.max(1, Number(review.round) || 0);
    review.attempt = Math.max(1, Number(review.attempt) || 0);
    logReview(id, `review stuck with no live critic (round ${review.round}/${MAX_ROUNDS}); restarting the critic`);
    startCritic(id, review);
  } catch (e) {
    logReview(id, `could not restart the stuck review: ${String(e.message).slice(0, 300)}`);
    surface(id, "VISUAL REVIEW (interrupted: foreman could not restart the critic)", String(e.message).slice(0, 600));
  }
}

// Every critic task (for sweeps).
export function allCritics() {
  let names = [];
  try { names = fs.readdirSync(C.CRITICS); } catch { return []; }
  return names.map(C.meta).filter(Boolean);
}

// Review history lines for result() and the critics' total cost.
export function reviewText(m) {
  if (!isVisual(m)) return "";
  const r = m.review;
  const lines = [`Visual review: ${r ? `${r.status}${r.status === "surfaced" ? ` — ${r.outcome}` : ` (round ${r.round}/${MAX_ROUNDS})`}` : "not started (runs when the builder calls done)"}`];
  lines.push(`Review states: ${(m.review_states || []).join(", ")}`);
  for (const h of r?.history || []) {
    if (h.type === "shots") lines.push(`  ${h.at} screenshots missing: ${h.missing.join(", ")}${h.final ? " (gave up)" : " (sent back)"}`);
    else lines.push(`  round ${h.round}${h.attempt > 1 ? ` retry ${h.attempt - 1}` : ""}: ${h.verdict || `critic failed (${h.failed})`}${h.issues ? `\n${h.issues.split("\n").map((l) => `      ${l}`).join("\n")}` : ""}`);
  }
  if (r?.shots?.length) lines.push(`Screenshots:\n${r.shots.map((s) => `  ${s.state}: ${s.path}${fs.existsSync(s.path) ? "" : "  (missing)"}`).join("\n")}`);
  return lines.join("\n");
}

// Each critic run of the task with the route it ran on, for pricing:
// [{ id, route, cost, tokens }]. A critic may run on another route than its
// builder task (the router can switch between the two).
export function criticRuns(m) {
  return (m.review?.critics || []).map((cid) => {
    const ev = C.events(cid);
    return { id: cid, route: C.taskRoute(C.meta(cid)), cost: ev.cost, tokens: ev.tokens };
  });
}

export function criticEvents(m) {
  const total = { cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } };
  for (const cid of m.review?.critics || []) {
    const ev = C.events(cid);
    total.cost += ev.cost;
    for (const k of Object.keys(total.tokens)) total.tokens[k] += ev.tokens[k] || 0;
  }
  return total;
}
