// Text for foreman events, as the planner sees it. wait_any (src/server.js) and
// the plugin's event stream (src/watch.js) both use these, so Opus gets the
// same words from either path.
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";
import * as RV from "./review.js";

export function fmtEvent(e) {
  const m = C.meta(e.task) || {};
  if (e.kind === "user_action") return `USER ACTION on ${e.task} (${m.title}): ${e.text}`;
  if (e.kind === "question") return `QUESTION from ${e.task} (${m.title}) — question_id ${e.qid}\n${e.question}\nOptions: ${(e.options || []).join(" | ") || "-"}\nBuilder's default: ${e.my_default}\n→ answer(task_id="${e.task}", question_id="${e.qid}", text=...)`;
  if (e.kind === "done") return `DONE ${e.task} (${m.title})\nSummary: ${e.summary}\nRisks: ${e.risks || "-"}\nDefaults taken without your answer: ${(e.defaults || []).join("; ") || "none"}${m.branch ? `\nWorktree: ${m.cwd}` : ""}${e.artifacts?.length ? `\nArtifacts: ${e.artifacts.map((a) => path.resolve(m.cwd, a)).join(", ")}` : ""}\n→ call result("${e.task}") to review.`;
  return `${e.kind.toUpperCase()} ${e.task} (${m.title}): ${e.text}`;
}

// "reviewing (round N/3)" for a task in the visual review loop.
export function reviewingLabel(t) { return `reviewing (round ${t.review?.round || 1}/${RV.MAX_ROUNDS})`; }

const runningTasks = () => C.allTasks().filter((t) => t.state === "running");

// Questions with no answer yet, across the tasks that are running, oldest first.
// A question file tasks/<id>/questions/<qid>.json with no matching
// tasks/<id>/answers/<qid>.json is still waiting for the planner.
export function openQuestions(tasks = runningTasks()) {
  const out = [];
  for (const m of tasks) {
    const qd = path.join(C.taskDir(m.id), "questions");
    let files = [];
    try { files = fs.readdirSync(qd).filter((f) => f.endsWith(".json")); } catch { continue; }
    for (const f of files) {
      if (fs.existsSync(path.join(C.taskDir(m.id), "answers", f))) continue;
      const q = C.readJSON(path.join(qd, f), {});
      out.push({ kind: "question", task: m.id, qid: f.replace(/\.json$/, ""),
        question: q.question || "", options: q.options || [], my_default: q.my_default || "", t: q.t || "" });
    }
  }
  return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

// The OPEN QUESTIONS block for a wait_any result, or "". Questions already in the
// same result as inbox events are not listed twice.
export function openQuestionsText(events = [], open = openQuestions()) {
  const shown = new Set(events.filter((e) => e.kind === "question").map((e) => `${e.task}/${e.qid}`));
  const rest = open.filter((q) => !shown.has(`${q.task}/${q.qid}`));
  return rest.length ? `OPEN QUESTIONS (not answered yet):\n\n${rest.map(fmtEvent).join("\n\n---\n\n")}` : "";
}

// The whole text wait_any returns for a set of inbox events: the events, then
// any other open questions.
export function eventsText(events, open = []) {
  const text = events.map(fmtEvent).join("\n\n---\n\n");
  const block = openQuestionsText(events, open);
  return block ? `${text}\n\n${block}` : text;
}

// wait_any's timeout line: a builder sitting on an unanswered question says so
// instead of showing stale progress text.
export function waitingLine(running, open = []) {
  const newest = new Map();
  for (const q of open) newest.set(q.task, q); // oldest first, so the newest wins
  const parts = running.map((t) => {
    const q = newest.get(t.id);
    const what = q ? `waiting for your answer to ${q.qid}`
      : t.state === "queued" ? "queued: " + t.waiting : t.state === "reviewing" ? reviewingLabel(t) : t.progress || "no progress note";
    return `${t.id} (${t.title}, ${what})`;
  });
  return `No events yet. Still running: ${parts.join("; ")}. Call wait_any again.`;
}
