#!/usr/bin/env node
// Event and board stream for the Claude Code plugin. Prints NDJSON to stdout.
//   node src/watch.js --project <dir> --session <sessionId> [--consume]
// Every 1.5 s: settle builder exits (C.sweepExits), print the board when it
// changed, and with --consume take the inbox events that belong to this session
// (tasks whose plannerSession is ours; older tasks without one: this project's,
// while we own it) and print them as one line, as wait_any would.
// Exits when stdin ends or on SIGTERM. See docs/plugin-design.md, "Interfaces".
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as C from "./core.js";
import * as O from "./owner.js";
import { buildBoard } from "./board.js";
import { eventsText, openQuestions } from "./events.js";

const TICK_MS = Number(process.env.FOREMAN_WATCH_MS) > 0 ? Number(process.env.FOREMAN_WATCH_MS) : 1500;
const HEARTBEAT_MS = 30_000;

function args(argv) {
  const out = { consume: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project") out.project = argv[++i];
    else if (argv[i] === "--session") out.session = argv[++i];
    else if (argv[i] === "--consume") out.consume = true;
  }
  return out;
}

const print = (v) => { try { process.stdout.write(JSON.stringify(v) + "\n"); } catch {} };
let lastError = "";
// Print a failure the watcher survives, once until a different one happens.
function error(message) {
  if (message === lastError) return;
  lastError = message;
  print({ type: "error", message });
}

const opts = args(process.argv.slice(2));
if (!opts.project || !opts.session) {
  process.stderr.write("usage: node src/watch.js --project <dir> --session <sessionId> [--consume]\n");
  process.exit(2);
}

let project;
try { project = C.repoRoot(path.resolve(opts.project)); }
catch (e) { print({ type: "error", message: String(e.message || e) }); process.exit(1); }

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const root = real(project);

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

let lastHash = "";
function printBoard() {
  const board = buildBoard(project);
  const hash = crypto.createHash("sha1").update(JSON.stringify(board)).digest("hex");
  if (hash === lastHash) return;
  lastHash = hash;
  print(board);
}

// Take this project's inbox files, delete them, print one events line.
// A task that records its planner session: only that session takes its events,
// owner or not. An older task without one: this project's, while we own it.
function takes(taskId, isOwner) {
  const m = C.meta(taskId);
  const match = C.eventSessionMatch(m, opts.session);
  if (match !== null) return match;
  return isOwner && ours(taskId);
}

function consume(isOwner) {
  let files = [];
  try { files = fs.readdirSync(C.INBOX).filter((f) => f.endsWith(".json")).sort(); } catch { return; }
  const evs = [];
  for (const f of files) {
    const file = path.join(C.INBOX, f);
    const e = C.readJSON(file, null);
    // wait_any takes unreadable files too, so they do not sit in the inbox forever.
    if (e && !takes(e.task, isOwner)) continue;
    try { fs.rmSync(file, { force: true }); } catch { continue; }
    if (e) evs.push(e);
  }
  if (!evs.length) return;
  const running = C.allTasks().filter((t) => t.state === "running" && t.project && real(t.project) === root);
  print({ type: "events", text: eventsText(evs, openQuestions(running)), events: evs });
}

let lastBeat = 0;
let busy = false;
function tick() {
  if (busy) return;
  busy = true;
  try {
    try { C.sweepExits(); } catch (e) { error(`sweepExits failed: ${e.message || e}`); }
    let mine = false;
    try { mine = owns(); } catch (e) { error(`owner check failed: ${e.message || e}`); }
    if (mine && Date.now() - lastBeat >= HEARTBEAT_MS) {
      try { O.refresh(project, opts.session); lastBeat = Date.now(); } catch (e) { error(`heartbeat failed: ${e.message || e}`); }
    }
    try { printBoard(); } catch (e) { error(`board failed: ${e.message || e}`); }
    if (opts.consume) {
      try { consume(mine); } catch (e) { error(`events failed: ${e.message || e}`); }
    }
  } finally { busy = false; }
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
