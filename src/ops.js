// Planner operations shared by the MCP server (src/server.js) and the web
// dashboard server: answer, reply, note, message, merge, discard, stop.
// Each function returns a plain result string on success and throws an Error
// whose message is what the planner tools show on failure. `by` is the actor
// that caused the action ("OPUS" or "USER"); it becomes the log `from` field,
// is stored with answers, and gets an inbox user_action event for the user.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import * as C from "./core.js";
import * as RV from "./review.js";
import * as S from "./sessions.js";

export const need = (id) => { const m = C.meta(id); if (!m) throw new Error(`unknown task ${id}`); return m; };

// Tell Opus what the user did, so it learns about the action from its inbox.
function userDid(task, by, text) {
  if (by === "USER") C.inbox(task, "user_action", { text });
}

// The progress label ask_architect sets; it must not outlive the question.
export const WAITING_LABEL = "waiting for architect: ";

// Replace a stale "waiting for architect" label once a question is settled.
export function clearWaiting(task, label = "answered: continuing") {
  const m = C.meta(task);
  if (m && String(m.progress || "").startsWith(WAITING_LABEL)) C.setMeta(task, { progress: label, progressAt: C.now() });
}

// A planner session that acts on a task takes over its events: a task started
// by a session that has since ended would otherwise never be heard from again.
// A task whose own planner session is still alive stays with it, so a second
// session that touches it never cuts the first one off. Only Opus adopts; the
// plugin and the dashboard act as USER.
export function adopt(task, by) {
  if (by !== "OPUS") return;
  const s = C.plannerSession();
  if (!s) return;
  const m = C.meta(task);
  if (!m || m.plannerSession === s) return;
  if (m.plannerSession && S.plannerAlive(m.plannerSession, m.project)) return;
  C.setMeta(task, { plannerSession: s });
}

// Drop inbox events of `kind` for this task that match `pred`: they are stale.
function dropInbox(task, kind, pred = () => true) {
  let files = [];
  try { files = fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")); } catch { return; }
  for (const f of files) {
    const e = C.readJSON(path.join(C.INBOX, f));
    if (e && e.task === task && e.kind === kind && pred(e)) fs.rmSync(path.join(C.INBOX, f), { force: true });
  }
}

// notify: false skips the user_action event; the plugin tells Opus itself.
export async function answer({ task, questionId, text, by, notify = true }) {
  need(task);
  const qid = String(questionId ?? "");
  if (!/^[\w-]+$/.test(qid) || !fs.existsSync(path.join(C.taskDir(task), "questions", `${qid}.json`))) {
    throw new Error(`No question ${qid} on ${task}`);
  }
  adopt(task, by);
  const dir = path.join(C.taskDir(task), "answers");
  fs.mkdirSync(dir, { recursive: true });
  // Write a temp file, then link it into place: the link fails when an answer
  // is already there, and the builder never reads a half-written file.
  const file = path.join(dir, `${qid}.json`);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ text, t: C.now(), by }, null, 2));
  try { fs.linkSync(tmp, file); }
  catch (e) { if (e.code === "EEXIST") throw new Error(`Question ${qid} on ${task} is already answered.`); throw e; }
  finally { fs.rmSync(tmp, { force: true }); }
  dropInbox(task, "question", (e) => e.qid === qid);
  clearWaiting(task);
  C.log(by, task, "answer", text, { qid });
  if (notify !== false) userDid(task, by, `USER answered ${qid}: ${text}`);
  return "Answer sent.";
}

export async function reply({ task, text, by }) {
  let m = need(task);
  if (m.state === "merged") throw new Error(`${task} is merged. Use reopen(task_id, message) to continue it on a fresh branch.`);
  if (["queued", "discarded"].includes(m.state)) throw new Error(`${task} is ${m.state}.`);
  adopt(task, by);
  // A task that failed to start, or a build that never got its worktree, has
  // no checkout of its own: queue it again so foreman builds the worktree
  // first. Restarting it here would run a builder in the user's checkout.
  if (m.state === "failed" || (m.mode === "build" && !m.branch && !["running", "reviewing", "starting"].includes(m.state))) {
    C.log(by, task, "reply", text);
    userDid(task, by, `USER replied: ${text}`);
    C.addNote(task, text, "note");
    C.setMeta(task, { state: "queued", waiting: null, stopReason: null });
    C.scheduleQueue();
    return `Requeued ${task}; foreman will build its worktree and start it (your message goes with it).`;
  }
  if (m.state === "running") {
    const hasDone = fs.existsSync(path.join(C.taskDir(task), "done.json"));
    for (let i = 0; hasDone && m.state === "running" && i < 20; i++) { await C.sleep(1000); C.sweepExits(); m = need(task); }
  }
  C.log(by, task, "reply", text);
  userDid(task, by, `USER replied: ${text}`);
  // True once the text sits in the notes queue, so it is not sent twice.
  let textQueued = false;
  if (m.state === "running") {
    // Under the settle lock: settleExit takes queued notes and sets the final
    // state while it holds it, so the note either reaches that settle or the
    // state we read afterwards is the settled one.
    const state = await underSettleLock(task, () => { C.addNote(task, text, "reply"); return need(task).state; });
    m = need(task);
    if (state === "running") {
      return `${task} is still running, so the follow-up is queued and goes to it as soon as this run ends. For something it must know now, use note().`;
    }
    textQueued = true;
  }
  // A reply during a visual review means the architect takes over: the
  // critic stops and the builder gets this message instead.
  if (m.state === "reviewing") { await RV.cancelReview(task, `${by} replied`); m = need(task); }
  fs.rmSync(path.join(C.taskDir(task), "done.json"), { force: true });
  if (m.files?.length) { const c = C.claim(task, m.files); if (c.length) throw new Error(`File conflict: ${c.join(", ")}`); }
  // A new run starts with clean per-run flags.
  C.setMeta(task, { stopReason: null, stallReported: null, budgetReported: null, autoRetries: 0, defaults: [] });
  const queued = C.takeNotes(task);
  const body = textQueued ? (queued || `ARCHITECT FOLLOW-UP: ${text}`) : `${text}${queued ? `\n\n${queued}` : ""}`;
  C.runBuilder(task, `FOREMAN TASK ${task} — follow-up from the architect:\n${body}\n\nCall \`done\` again when finished.`);
  return `Sent to ${task}; it is running again. Call wait_any.`;
}

export async function note({ task, text, by }) {
  const m = need(task);
  // Merged, discarded and failed tasks never run again (reply() handles
  // failed ones by re-queuing): a note there would only be lost.
  if (["merged", "discarded", "failed"].includes(m.state) || (m.state !== "running" && !["done", "stopped", "queued", "starting"].includes(m.state))) {
    throw new Error(`${task} is ${m.state}, not running. Use reply().`);
  }
  adopt(task, by);
  C.log(by, task, "note", text);
  userDid(task, by, `USER sent a note: ${text}`);
  const savedFinished = (state) => `${task} finished before the note arrived (state ${state}). The note is saved and goes to the builder with your next reply("${task}", ...). Reply now if it changes the work.`;
  const savedNotStarted = `${task} has not started yet; the note is saved and goes into its first prompt.`;
  // A finished builder keeps the note for its next reply run instead of
  // losing it (reply drains the same queue): the planner sent the note
  // just as the builder finished.
  if (["done", "stopped"].includes(m.state)) {
    C.addNote(task, text, "note");
    return savedFinished(m.state);
  }
  // Not started yet: launch() puts queued notes into the first prompt.
  if (["queued", "starting"].includes(m.state)) {
    C.addNote(task, text, "note");
    return savedNotStarted;
  }
  const msg = `ARCHITECT NOTE for task ${task} (read it, adjust your work, then carry on): ${text}`;
  if (C.steer(m.session, msg)) return "Note delivered; the builder sees it before its next step.";
  // Queue it under the settle lock, as reply does: a run that settled
  // meanwhile would never read it.
  const settledState = await underSettleLock(task, () => {
    const cur = need(task);
    if (cur.state !== "running") return cur.state;
    C.addNote(task, text, "note");
    return "running";
  });
  if (settledState === "running") return "Could not reach the session directly, so the note is queued: the builder gets it with its next foreman tool call, or when this run ends.";
  // The run ended while the note was on its way: save it the same way.
  const state = settledState;
  if (["done", "stopped"].includes(state)) {
    C.addNote(task, text, "note");
    return savedFinished(state);
  }
  if (["queued", "starting"].includes(state)) {
    C.addNote(task, text, "note");
    return savedNotStarted;
  }
  throw new Error(`${task} is ${state} now: its run ended before the note could be queued. Use reply().`);
}

// Run fn under the task's settle lock (core.settleExit holds it while it takes
// queued notes and sets the run's final state), waiting up to waitMs for it.
// When the lock stays taken, fn runs anyway: the caller's state check is then
// the best that can be done.
export async function underSettleLock(task, fn, waitMs = 90_000) {
  const lock = path.join(C.taskDir(task), "settle.lock");
  const end = Date.now() + waitMs;
  let held = C.takeLock(lock);
  while (!held && Date.now() < end) { await C.sleep(200); held = C.takeLock(lock); }
  try { return fn(); } finally { if (held) fs.rmSync(lock, { force: true }); }
}

// The web dashboard's one "message" action: a note while it runs, a reply otherwise
// (also when the run ends while the note is on its way).
export async function message({ task, text, by }) {
  const m = need(task);
  if (m.state !== "running") return reply({ task, text, by });
  try { return await note({ task, text, by }); }
  catch (e) { if (need(task).state !== "running") return reply({ task, text, by }); throw e; }
}

// Tell a builder like note() does: steer it while it runs, otherwise queue
// the text so it goes with the next reply or the first prompt.
async function tellBuilder(task, text) {
  const m = C.meta(task);
  if (!m) return;
  if (m.state !== "running") { C.addNote(task, text, "note"); return; }
  if (C.steer(m.session, text)) return;
  // Queue it under the settle lock, as note() does: a run that settled
  // meanwhile would never read it.
  const state = await underSettleLock(task, () => {
    const cur = need(task);
    if (cur.state !== "running") return cur.state;
    C.addNote(task, text, "note");
    return "running";
  });
  if (state !== "running") C.addNote(task, text, "note");
}

// Hand files from one open build task to another: scope changed mid-flight,
// so both file lists, the claims and both builders move together. Accepts
// fromTask/toTask or the MCP tool's from_task/to_task names.
export async function moveFiles({ files, fromTask, from_task, toTask, to_task, note: plannerNote, by = "OPUS" }) {
  const from = fromTask ?? from_task;
  const to = toTask ?? to_task;
  const wanted = [...new Set((files || []).map((f) => String(f).trim()).filter(Boolean))];
  if (!wanted.length) throw new Error("move_files needs at least one file");
  if (String(from) === String(to)) throw new Error(`move_files needs two different tasks, got ${from} twice`);
  const fm = need(from);
  const tm = need(to);
  for (const [id, m] of [[from, fm], [to, tm]]) {
    if (m.mode !== "build") throw new Error(`${id} is a ${m.mode} task; move_files works only between build tasks`);
    if (["merged", "discarded", "failed"].includes(m.state)) throw new Error(`${id} is ${m.state}; move_files needs an open build task`);
  }
  if (fm.project !== tm.project) throw new Error(`${from} and ${to} are in different projects (${fm.project} vs ${tm.project}); move_files works only within one project`);
  const notOwned = wanted.filter((f) => !(fm.files || []).includes(f));
  if (notOwned.length) throw new Error(`${from} does not own ${notOwned.join(", ")}`);
  adopt(from, by);
  adopt(to, by);

  const list = wanted.join(", ");
  const extra = plannerNote && String(plannerNote).trim() ? ` ${String(plannerNote).trim()}` : "";
  const fromText = `ARCHITECT: you no longer own ${list}; ${to} does now. Stop editing them. If you already changed them, revert your changes to those files (git checkout -- ${list} in your worktree) unless the note says otherwise.${extra}`;
  const toText = `ARCHITECT: you now own ${list} (moved from ${from}). ${from} may have started on them; do not expect its changes.${extra}`;

  C.setMeta(from, { files: (fm.files || []).filter((f) => !wanted.includes(f)) });
  C.setMeta(to, { files: [...new Set([...(tm.files || []), ...wanted])] });
  C.moveClaims(fm.project, wanted, to);

  const summary = `Moved ${list} from ${from} to ${to}: updated both file lists and claims and told both builders.`;
  C.log(by, from, "move_files", summary);
  C.log(by, to, "move_files", summary);
  await tellBuilder(from, fromText);
  await tellBuilder(to, toText);
  // A task queued on these files may be free now.
  C.scheduleQueue();
  return summary;
}
export const move_files = moveFiles;

function cleanup(m) {
  try { C.git(m.project, "worktree", "remove", "--force", m.cwd); } catch {}
  try { C.git(m.project, "branch", "-D", m.branch); } catch {}
}

// Commits on the task's branch that the project's checked-out branch lacks;
// null when git cannot tell (the merge then goes ahead and reports any error).
function aheadOfTarget(m) {
  try { return Number(C.git(m.project, "rev-list", "--count", `HEAD..${m.branch}`)); } catch { return null; }
}

// Task files that are changed or untracked in the project checkout itself: the
// usual sign of a builder that wrote by absolute path outside its worktree.
function strayNote(m) {
  if (!m.files?.length) return "";
  let stray = [];
  try { stray = C.statusPaths(m.project, ...m.files).filter(Boolean); } catch { return ""; }
  return stray.length ? `These task files are changed or untracked in the project checkout instead (the builder probably wrote them by absolute path): ${stray.join(", ")}. ` : "";
}

// True when the index of the checkout at `cwd` differs from HEAD.
function hasStaged(cwd) {
  try { C.git(cwd, "diff", "--cached", "--quiet"); return false; } catch (e) { return e.status === 1; }
}
// True while a merge is half done (a real merge, not a squash).
function hasMergeHead(cwd) {
  try { C.git(cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD"); return true; } catch { return false; }
}
// Changed or untracked files left in the task's worktree. Foreman's own files
// (opencode.json, .foreman/ screenshots, the node_modules link) do not count.
// An empty list when the worktree is gone: only the branch is merged then.
export function dirtyWorktree(m) {
  if (!m.cwd || m.cwd === m.project || !fs.existsSync(m.cwd)) return [];
  let paths = [];
  try { paths = C.statusPaths(m.cwd); } catch { return []; }
  const own = (f) => f === C.BUILDER_CONFIG || f.startsWith(".foreman/") || (m.linkedNodeModules && /^node_modules\/?$/.test(f));
  return paths.filter((f) => f && !own(f));
}

async function mergeOne(task_id, squash, by) {
  let m = need(task_id);
  if (m.mode !== "build") throw new Error(`${task_id}: scout tasks have nothing to merge`);
  if (m.state === "merged") return `${task_id} already merged`;
  adopt(task_id, by);
  // done() arrives a few seconds before the OpenCode process exits.
  const hasDone = fs.existsSync(path.join(C.taskDir(task_id), "done.json"));
  for (let i = 0; m.state === "running" && hasDone && i < 60; i++) { await C.sleep(1000); C.sweepExits(); m = need(task_id); }
  if (m.state === "reviewing") throw new Error(`${task_id} is in visual review (round ${m.review?.round || 1}/${RV.MAX_ROUNDS}); wait for its DONE, or reply() to take over`);
  if (["running", "queued", "starting"].includes(m.state)) throw new Error(`${task_id} is ${m.state}`);
  if (m.state === "discarded") throw new Error(`${task_id} is discarded: nothing to merge`);
  if (m.state === "failed" || !m.branch) throw new Error(`${task_id} never started: nothing to merge. reply() queues it again.`);
  if (!["done", "stopped"].includes(m.state)) throw new Error(`${task_id} is ${m.state}: only done or stopped tasks merge`);
  // The merge goes into the branch checked out at the task's project path
  // (a linked worktree is its own project), never a guess.
  const problem = C.mergeTargetProblem(m);
  if (problem) throw new Error(`${task_id}: not merged: ${problem}`);
  // Staged changes are the user's: a failed merge must never touch them, and
  // a squash merge would mix them into the task's commit.
  if (hasStaged(m.project)) throw new Error(`${task_id}: not merged: the project checkout has staged changes; commit or unstage them first`);
  let commitError = "";
  try { C.commitWorktree(task_id); } catch (e) { commitError = String(e.stderr || e.message).trim().slice(0, 600); }
  // Work that did not reach the branch would be lost with the worktree.
  if (dirtyWorktree(m).length) {
    throw new Error(`${task_id}: not merged: its worktree still has uncommitted changes (commit failed: ${commitError || "unknown reason"}). The worktree is kept.`);
  }
  // A branch with nothing the target lacks merges as a silent "Already up to
  // date": no commit, and the cleanup below would then delete the worktree as
  // if the work had landed. Refuse it and keep everything instead.
  if (aheadOfTarget(m) === 0) {
    if (commitError) throw new Error(`${task_id}: not merged: foreman could not commit its worktree (${commitError}). The worktree and branch are kept.`);
    throw new Error(`${task_id}: not merged: its branch has no commits that the checked-out branch lacks, so there is nothing to merge. ${strayNote(m)}The worktree and branch are kept. Reply to the builder to write its files inside its worktree (${m.cwd}) with repo-relative paths, or discard the task if it needed no change.`);
  }
  try {
    if (squash) {
      C.git(m.project, "merge", "--squash", "-q", m.branch);
      C.git(m.project, "commit", "-q", "-m", m.title, "-m", `foreman task ${task_id}`);
    } else C.git(m.project, "merge", "--no-ff", "-q", "-m", `Merge foreman ${task_id}: ${m.title}`, m.branch);
  }
  catch (e) {
    const err = String(e.stderr || e.message).trim();
    let unmerged = "";
    try { unmerged = C.git(m.project, "diff", "--name-only", "--diff-filter=U"); } catch {}
    const conflict = Boolean(unmerged) || /CONFLICT/.test(err);
    // Undo only what this merge started. A real merge leaves MERGE_HEAD. A
    // squash leaves none, but the index was clean before (checked above), so
    // staged changes now are the squash's own. Otherwise touch nothing.
    let undo = "nothing was changed";
    if (hasMergeHead(m.project)) {
      try { C.git(m.project, "merge", "--abort"); undo = "merge aborted"; }
      catch (e2) { undo = `merge --abort failed: ${String(e2.stderr || e2.message).trim().slice(0, 300)}`; }
    } else if (squash && hasStaged(m.project)) {
      try { C.git(m.project, "reset", "-q", "--merge"); undo = "squash undone"; }
      catch (e2) { undo = `undoing the squash failed: ${String(e2.stderr || e2.message).trim().slice(0, 300)}`; }
    }
    if (conflict) {
      const files = unmerged ? ` in ${unmerged.split("\n").join(", ")}` : "";
      throw new Error(`${task_id}: merge conflict${files}, ${undo}. Reply to the builder to rebase on the current branch, or merge by hand.\n${err.slice(0, 1200)}`);
    }
    throw new Error(`${task_id}: not merged: git failed (${undo}).\n${err.slice(0, 1200)}`);
  }
  // The merge commit is the task's diff from now on: the branch and worktree
  // are removed below. A squash merge is still one commit, so ^1.. works for both.
  let mergeCommit = "";
  try { mergeCommit = C.git(m.project, "rev-parse", "HEAD"); } catch {}
  cleanup(m);
  C.setMeta(task_id, { state: "merged", mergedAt: C.now(), ...(mergeCommit ? { mergeCommit } : {}) });
  C.log(by, task_id, "merged", m.title);
  // No plan advance here: merge() calls it after this task's tests pass
  // (or right away when it runs no test_cmd), so a step never closes
  // while main is red.
  const partial = m.state === "stopped" ? `\nnote: ${task_id} was stopped without done; merged its partial work` : "";
  const hooks = C.hookFailureNote(C.meta(task_id));
  return `${task_id} merged (${m.title})${partial}${hooks ? `\nnote: ${hooks}` : ""}`;
}

export async function merge({ taskIds, squash = false, testCmd, by }) {
  const out = [];
  const merged = [];
  for (const id of taskIds) {
    let line;
    try { line = await mergeOne(id, squash, by); merged.push(id); }
    catch (e) { out.push(`STOPPED: ${e.message}`); break; }
    const m = need(id);
    if (testCmd) {
      try { execSync(testCmd, { cwd: m.project, stdio: "pipe", timeout: 600000 }); }
      catch (e) {
        out.push(line);
        out.push(`  TESTS FAIL after ${id} (exit ${e.status}). Stopped merging.\n${C.clip(`${e.stdout || ""}${e.stderr || ""}`, 2500)}`);
        if (m.plan_step) out.push(`  plan step ${m.plan_step} stays open: tests failed after ${id}`);
        break;
      }
      const planNote = C.advancePlan(m.project, m.plan_step, "merged");
      out.push(`${line}${planNote ? ` — ${planNote}` : ""}`);
      out.push(`  tests pass after ${id}`);
    } else {
      const planNote = C.advancePlan(m.project, m.plan_step, "merged");
      out.push(`${line}${planNote ? ` — ${planNote}` : ""}`);
    }
  }
  const started = C.scheduleQueue();
  if (started.length) out.push(`Started queued: ${started.map((i) => `${i} (${C.meta(i).title})`).join(", ")}`);
  for (const id of merged) userDid(id, by, `USER merged ${id}`);
  return out.join("\n");
}

export async function discard({ task, by }) {
  const m = need(task);
  adopt(task, by);
  if (m.state === "reviewing") await RV.cancelReview(task, "discarded", "stopped");
  if (m.state === "running") await C.stopTask(task, "discarded");
  else C.killTaskOrphans(m);
  if (m.mode === "build" && m.branch) cleanup(m);
  C.releaseClaims(task); C.setMeta(task, { state: "discarded", discardedAt: C.now() }); C.log(by, task, "discarded", m.title);
  userDid(task, by, `USER discarded ${task}`);
  const waiting = C.allTasks().filter((t) => t.state === "queued" && (t.depends_on || []).includes(task));
  C.scheduleQueue();
  return `Discarded ${task}.${waiting.length ? ` These queued tasks depend on it and will never start until you discard or re-delegate them: ${waiting.map((t) => t.id).join(", ")}` : ""}`;
}

export async function stop({ task, by }) {
  const m = need(task);
  adopt(task, by);
  if (m.state === "reviewing") {
    await RV.cancelReview(task, `${by} stopped it`, "stopped");
    userDid(task, by, `USER stopped ${task}`);
    return `Stopped the visual review of ${task}. Its work is kept; reply() continues it.`;
  }
  const wasRunning = m.state === "running";
  const msg = await C.stopTask(task, "stopped");
  C.sweepExits();
  if (wasRunning) userDid(task, by, `USER stopped ${task}`);
  return msg;
}
