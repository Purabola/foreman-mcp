// Which planner sessions are alive. A task records the Claude Code session that
// delegated it (meta.plannerSession), and only that session gets its events.
// When the session ends, another planner of the project may take them over
// (events.js mayTake, ops.js adopt). Event age alone cannot tell an ended
// session from a busy one (a planner reviewing a result for two minutes), so
// every planner MCP server writes a heartbeat:
//   ~/.foreman/sessions/<session>.json = { session, pid, at }
// A session is alive while that file's pid runs and the file was written in the
// last STALE_MS, or while the foreman plugin of that session owns the project
// (a fresh owner file that names it). The MCP server lives as long as its
// Claude Code session, and is shared by that session's subagents.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as C from "./core.js";
import * as O from "./owner.js";

export const SESSIONS = path.join(C.HOME, "sessions");
// How often a planner server rewrites its heartbeat.
export const BEAT_MS = 30_000;
// A heartbeat older than this counts as dead even if its pid runs: the pid may
// belong to another process by now. Long enough for a server whose event loop
// is held by a synchronous call (merge's test_cmd runs up to 10 minutes).
export const STALE_MS = 30 * 60_000;

const fileOf = (session) => {
  const s = String(session);
  const name = /^[\w-]{1,100}$/.test(s) ? s : crypto.createHash("sha1").update(s).digest("hex");
  return path.join(SESSIONS, `${name}.json`);
};

export function readBeat(session) {
  if (!session) return null;
  const b = C.readJSON(fileOf(session), null);
  return b && b.session === session && typeof b.at === "string" ? b : null;
}

// Write this process's heartbeat for `session`.
export function beat(session, pid = process.pid) {
  if (!session) return null;
  fs.mkdirSync(SESSIONS, { recursive: true });
  const b = { session, pid, at: C.now() };
  C.writeJSON(fileOf(session), b);
  return b;
}

// Remove the heartbeat if this process wrote it (a clean exit).
export function end(session, pid = process.pid) {
  const b = readBeat(session);
  if (b && b.pid === pid) { try { fs.rmSync(fileOf(session), { force: true }); } catch {} }
}

// Keep a heartbeat for `session` while this process runs. Returns a stop function.
export function keepAlive(session) {
  if (!session) return () => {};
  try { beat(session); } catch {}
  const timer = setInterval(() => { try { beat(session); } catch {} }, BEAT_MS);
  timer.unref?.();
  const stop = () => { clearInterval(timer); try { end(session); } catch {} };
  process.once("exit", stop);
  return stop;
}

// True while a planner MCP server of `session` runs.
export function sessionAlive(session, at = Date.now()) {
  const b = readBeat(session);
  if (!b) return false;
  const t = Date.parse(b.at);
  if (!Number.isFinite(t) || at - t > STALE_MS) return false;
  return C.pidAlive(b.pid);
}

// True while `session` is alive as the planner of `project`: its MCP server
// runs, or its foreman plugin owns the project (it wakes that session).
export function plannerAlive(session, project, at = Date.now()) {
  if (!session) return false;
  if (sessionAlive(session, at)) return true;
  if (!project) return false;
  try { return O.ownerFresh(project, at) && O.ownerCovers(O.readOwner(project), session); } catch { return false; }
}
