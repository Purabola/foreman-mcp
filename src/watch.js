#!/usr/bin/env node
// Event and board stream for the Claude Code plugin. Prints NDJSON to stdout.
//   node src/watch.js --project <dir> --session <sessionId> [--alias <oldId>]... [--consume]
// Every 1.5 s: print the board when it changed (or when the owner's claim goes
// stale, so a peer learns the owner is gone), and with --consume settle
// builder exits (C.sweepExits) and take the inbox events that belong to this
// session (tasks whose plannerSession is ours, under --session or an --alias:
// the ids this Claude Code process had before /clear; older tasks without one:
// this project's, while we own it; events of a planner session that ended,
// see events.js mayTake) and print them as one line, as wait_any would. Tasks
// a subagent delegated (meta.plannerAgent) are left to that subagent's wait_any.
// A watcher that does not own the project takes only its own session's events.
// Printed events are kept in ~/.foreman/taken/ for 10 minutes; a restarted
// --consume watcher prints its session's recent ones first as one
// {"type":"replay",...} line (see keepTaken/replay below).
// Exits when stdin ends or on SIGTERM. See docs/plugin-design.md, "Interfaces".
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import * as C from "./core.js";
import * as O from "./owner.js";
import { buildBoard } from "./board.js";
import { eventsText, openQuestions, mayTake, claimEvents, releaseClaims, dropClaims, recoverStaleClaims } from "./events.js";

const TICK_MS = Number(process.env.FOREMAN_WATCH_MS) > 0 ? Number(process.env.FOREMAN_WATCH_MS) : 1500;
const HEARTBEAT_MS = 30_000;

function args(argv) {
  const out = { consume: false, aliases: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project") out.project = argv[++i];
    else if (argv[i] === "--session") out.session = argv[++i];
    else if (argv[i] === "--alias") { const a = argv[++i]; if (a) out.aliases.push(a); }
    else if (argv[i] === "--consume") out.consume = true;
  }
  return out;
}

const print = (v) => { try { process.stdout.write(JSON.stringify(v) + "\n"); } catch {} };
let lastError = "";
let errorCount = 0;
// Print a failure the watcher survives, once until a different one happens
// or a tick passes with no failure.
function error(message) {
  errorCount += 1;
  if (message === lastError) return;
  lastError = message;
  print({ type: "error", message });
}

const opts = args(process.argv.slice(2));
// Run as a script only when this file is the entry point, so a test can
// import staleTaken below without starting the watcher.
function isMainModule() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
}
const isMain = isMainModule();
if (isMain && (!opts.project || !opts.session)) {
  process.stderr.write("usage: node src/watch.js --project <dir> --session <sessionId> [--consume]\n");
  process.exit(2);
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
let project;
if (isMain) {
  try { project = C.repoRoot(path.resolve(opts.project)); }
  catch (e) { print({ type: "error", message: String(e.message || e) }); process.exit(1); }
}
const root = project ? real(project) : "";

// Same rule as wait_any's mine(): an event of this project's task, or of a
// task that is gone (nobody else will want it).
function ours(taskId) {
  const m = C.meta(taskId);
  if (!m?.project) return true;
  return real(m.project) === root;
}

function owns() {
  const o = O.readOwner(project);
  return Boolean(o && o.session === opts.session);
}

// Every id of this session: the current one first, then the ones it had before /clear.
const ids = opts.session ? [opts.session, ...opts.aliases.filter((a) => a !== opts.session)] : [];

let lastHash = "";
function printBoard() {
  const board = buildBoard(project);
  // The owner's freshness is part of the hash: once a dead owner's heartbeat
  // stops, nothing else on an idle board changes, and a peer would never see
  // a board that tells it the owner is gone.
  const fresh = O.ownerFresh(project);
  const hash = crypto.createHash("sha1").update(JSON.stringify(board) + (fresh ? "|fresh" : "|stale")).digest("hex");
  if (hash === lastHash) return;
  lastHash = hash;
  print(board);
}

// Take this project's inbox files, print one events line, then move them to
// taken/ (keepTaken).
// A task that records its planner session: only that session takes its events,
// owner or not (or an orphaned event, see events.js mayTake). An older task
// without one: this project's, while we own it. A subagent's task: never (its
// wait_any takes them; it shares this session's id).
function takes(e, file, isOwner) {
  const m = C.meta(e.task);
  if (m?.plannerAgent) return false;
  return mayTake(e, m, ids, { isOwner: isOwner && ours(e.task), root, file });
}

// The same rule for a task with no event at hand: which open questions we show.
function takesTask(m, isOwner) {
  if (m?.plannerAgent) return false;
  return mayTake({ t: m.runStarted || m.created }, m, ids, { isOwner: isOwner && ours(m.id), root });
}

function consume(isOwner) {
  let files = [];
  try { files = fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).sort(); } catch { return; }
  const picked = [];
  for (const f of files) {
    const file = path.join(C.INBOX, f);
    const e = C.readJSON(file, null);
    // wait_any takes unreadable files too, so they do not sit in the inbox forever.
    if (e && !takes(e, file, isOwner)) continue;
    picked.push(file);
  }
  if (!picked.length) return;
  // Claim first: a planner's wait_any may be reading the same files.
  const claims = claimEvents(picked);
  const evs = claims.map((c) => c.e).filter(Boolean);
  if (!evs.length) { dropClaims(claims); return; }
  let text;
  try {
    const running = C.allTasks().filter((t) => t.state === "running" && takesTask(t, isOwner));
    text = eventsText(evs, openQuestions(running));
  } catch (err) { releaseClaims(claims); throw err; }
  keepTaken(claims);
  print({ type: "events", text, events: evs });
  dropClaims(claims);
}

// ── taken events, for replay ──
// The watcher does not delete the inbox files it prints: it moves each to
// ~/.foreman/taken/<same file name> with takenAt and takenBy (this --session).
// A restarted watcher of the same session (or of an --alias id) prints the
// recent ones once as a "replay" line, so events printed to a plugin that died
// before handling them are not lost; the plugin drops ids it already has.
// Files older than TAKEN_MS are pruned every tick. wait_any (src/server.js)
// still deletes what it takes: it has no replay consumer.
const TAKEN = path.join(C.HOME, "taken");
const TAKEN_MS = Number(process.env.FOREMAN_TAKEN_MS) > 0 ? Number(process.env.FOREMAN_TAKEN_MS) : 10 * 60_000;

function keepTaken(claims) {
  const takenAt = new Date().toISOString();
  try { fs.mkdirSync(TAKEN, { recursive: true }); } catch {}
  for (const c of claims) {
    if (!c.e || typeof c.e !== "object") continue;
    try { C.writeJSON(path.join(TAKEN, path.basename(c.file)), { ...c.e, takenAt, takenBy: opts.session }); }
    catch (err) { error(`keeping taken event failed: ${err.message || err}`); }
  }
}

// When a taken file was taken: its takenAt, else the file's mtime.
function takenTime(e, file) {
  const t = Date.parse(e?.takenAt);
  if (Number.isFinite(t)) return t;
  try { return fs.statSync(file).mtimeMs; } catch { return NaN; }
}

// Every taken file as { file, e, at }, unreadable ones with e null.
function readTaken() {
  let names = [];
  try { names = fs.readdirSync(TAKEN).filter((f) => f.endsWith(".json")); } catch { return []; }
  return names.map((f) => {
    const file = path.join(TAKEN, f);
    const e = C.readJSON(file, null);
    return { file, name: f, e, at: takenTime(e, file) };
  });
}

function pruneTaken(at = Date.now()) {
  for (const t of readTaken()) {
    if (Number.isFinite(t.at) && at - t.at <= TAKEN_MS) continue;
    try { fs.rmSync(t.file, { force: true }); } catch {}
  }
}

// A taken event is stale when the task has moved on past it: its meta is
// gone, it was merged or discarded, a done was superseded by a new run (the
// planner already replied), or its question already has an answer file (the
// same check openQuestions makes). The visual-review DONE is a "done" event
// carrying e.review, so the done rule covers it. Other events are kept.
export function staleTaken(e) {
  if (!e || typeof e !== "object" || !e.task) return true;
  const m = C.meta(e.task);
  if (!m) return true;
  if (m.state === "merged" || m.state === "discarded") return true;
  if (e.kind === "done" && ["running", "queued", "starting", "reviewing"].includes(m.state)) return true;
  if (e.kind === "question" && /^[\w-]+$/.test(String(e.qid || ""))) {
    try { if (fs.existsSync(path.join(C.taskDir(e.task), "answers", `${e.qid}.json`))) return true; } catch {}
  }
  return false;
}

// The replay line at start: this session's taken events younger than
// TAKEN_MS, oldest first. Stale ones (see staleTaken) are dropped and their
// files deleted, so a later restart does not reconsider them. No line when
// there are none left.
function replay(isOwner) {
  const at = Date.now();
  const mine = readTaken()
    .filter((t) => t.e && typeof t.e === "object" && ids.includes(t.e.takenBy) && Number.isFinite(t.at) && at - t.at <= TAKEN_MS)
    .sort((x, y) => x.at - y.at || x.name.localeCompare(y.name));
  const fresh = [];
  for (const t of mine) {
    if (staleTaken(t.e)) { try { fs.rmSync(t.file, { force: true }); } catch {} continue; }
    fresh.push(t);
  }
  if (!fresh.length) return;
  const evs = fresh.map((t) => t.e);
  const running = C.allTasks().filter((t) => t.state === "running" && takesTask(t, isOwner));
  print({ type: "replay", text: eventsText(evs, openQuestions(running)), events: evs });
}

let lastBeat = 0;
let busy = false;
function tick() {
  if (busy) return;
  busy = true;
  const before = errorCount;
  try {
    // Only a consuming watcher settles exits; a read-only one just shows the board.
    if (opts.consume) {
      try { C.sweepExits(); } catch (e) { error(`sweepExits failed: ${e.message || e}`); }
    }
    let mine = false;
    try { mine = owns(); } catch (e) { error(`owner check failed: ${e.message || e}`); }
    if (mine && Date.now() - lastBeat >= HEARTBEAT_MS) {
      try { O.refresh(project, opts.session); lastBeat = Date.now(); } catch (e) { error(`heartbeat failed: ${e.message || e}`); }
    }
    try { printBoard(); } catch (e) { error(`board failed: ${e.message || e}`); }
    if (opts.consume) {
      try { consume(mine); } catch (e) { error(`events failed: ${e.message || e}`); }
    }
    try { pruneTaken(); } catch (e) { error(`pruning taken events failed: ${e.message || e}`); }
  } finally {
    busy = false;
    // A tick with no error: the next failure is news again, even the same one.
    if (errorCount === before) lastError = "";
  }
}

if (isMain) {
  // Claims left by a reader that died go back to the inbox.
  if (opts.consume) { try { recoverStaleClaims(); } catch {} }
  // Events this session took before a restart, once, before anything else.
  if (opts.consume) {
    try { pruneTaken(); } catch {}
    let mine = false;
    try { mine = owns(); } catch {}
    try { replay(mine); } catch (e) { error(`replay failed: ${e.message || e}`); }
  }

  const timer = setInterval(tick, TICK_MS);
  tick();

  // Let pending output drain first: stdout on a macOS pipe is asynchronous.
  const quit = () => { clearInterval(timer); process.stdout.write("", () => process.exit(0)); };
  process.stdin.on("end", quit);
  process.stdin.on("close", quit);
  process.stdin.on("error", quit);
  process.stdin.resume();
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}
