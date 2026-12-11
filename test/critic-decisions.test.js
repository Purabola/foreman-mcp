// criticMessage (src/review.js) shows the planner's decisions — notes,
// follow-ups and answered questions — so the critic does not flag them.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-critic-decisions-")));
process.env.FOREMAN_HOME = path.join(base, "home");
delete process.env.FOREMAN_MODEL;

const C = await import("../src/core.js");
const RV = await import("../src/review.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const HEADING = "## Decisions the planner already made (do not flag these as defects; judge the screenshots against them)";
const review = { round: 1, shots: [{ state: "menu", path: "/shots/menu.png" }], history: [] };

// A task folder with just a spec: criticMessage reads spec.md and done.json
// (absent is fine) from it, and the notes/questions next to them.
function makeTask(id) {
  const dir = C.taskDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.md"), "Draw the pong screens.\n");
  return { id, kind: "ui", title: "pong screens", project: base };
}
const msgFor = (m) => RV.criticMessage(m, review, `crit_${m.id}_t1_r1_1`);

test("criticMessage shows the planner's note, follow-up and answered question, oldest first", () => {
  const m = makeTask("tdec1");
  // Delivered note first, then an answered question, then an undelivered reply.
  C.writeJSON(path.join(C.taskDir(m.id), "notes.json"), [
    { text: "Use a dark background.", kind: "note", t: "2026-01-01T00:00:00.000Z", delivered: true },
    { text: "Add a P-to-pause hint.", kind: "reply", t: "2026-01-03T00:00:00.000Z", delivered: false },
  ]);
  const qd = path.join(C.taskDir(m.id), "questions");
  const ad = path.join(C.taskDir(m.id), "answers");
  fs.mkdirSync(qd, { recursive: true });
  fs.mkdirSync(ad, { recursive: true });
  C.writeJSON(path.join(qd, "q1.json"), { question: "Big score text or small?", options: ["big", "small"], my_default: "small", t: "2026-01-02T00:00:00.000Z" });
  C.writeJSON(path.join(ad, "q1.json"), { text: "Big score text.", t: "2026-01-02T01:00:00.000Z", by: "OPUS" });
  // An unanswered question is not a planner decision: it stays out.
  C.writeJSON(path.join(qd, "q2.json"), { question: "Unanswered wonder?", options: [], my_default: "x", t: "2026-01-04T00:00:00.000Z" });

  const msg = msgFor(m);
  assert.ok(msg.includes(HEADING), "section heading present");
  assert.ok(msg.indexOf(HEADING) > msg.indexOf("Draw the pong screens."), "section after the task spec");
  assert.match(msg, /- note: Use a dark background\./);
  assert.match(msg, /- follow-up: Add a P-to-pause hint\./);
  assert.ok(msg.includes("Big score text or small?"), "question text shown");
  assert.ok(msg.includes("Big score text."), "answer text shown");
  assert.doesNotMatch(msg, /Unanswered wonder\?/, "unanswered question not shown");
  const at = (s) => msg.indexOf(s);
  assert.ok(at("Use a dark background.") < at("Big score text or small?") && at("Big score text or small?") < at("Add a P-to-pause hint."),
    "oldest first across notes and questions");
  assert.ok(msg.includes("Do not REVISE for anything the planner decided above."), "verdict instruction present");
});

test("criticMessage has no decisions section when the planner decided nothing", () => {
  const m = makeTask("tdec2");
  const msg = msgFor(m);
  assert.doesNotMatch(msg, /## Decisions the planner already made/);
  assert.ok(msg.includes("Do not REVISE for anything the planner decided above."), "verdict instruction still present");
});

test("decisions section clips each item and keeps the newest within about 4000 chars", () => {
  const m = makeTask("tdec3");
  const notes = [];
  for (let i = 0; i < 10; i += 1) {
    const text = `note-${i}-` + "x".repeat(600);
    notes.push({ text, kind: i % 2 ? "reply" : "note", t: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, delivered: i % 2 === 0 });
  }
  C.writeJSON(path.join(C.taskDir(m.id), "notes.json"), notes);

  const msg = msgFor(m);
  const start = msg.indexOf(HEADING);
  assert.ok(start >= 0, "section present");
  const rest = msg.slice(start);
  const next = rest.indexOf("\n## ", HEADING.length);
  const section = next >= 0 ? rest.slice(0, next) : rest;
  assert.ok(section.length <= 4000, `section is about 4000 chars, got ${section.length}`);
  assert.ok(section.includes("(older decisions clipped)"), "clipping is announced");
  assert.ok(section.includes("note-9-"), "newest item kept");
  assert.doesNotMatch(section, /note-0-/, "oldest item clipped away");
  // Each item is clipped to 600 chars: no 600-x run survives whole.
  assert.doesNotMatch(section, /x{600}/, "a long item is cut down");
});
