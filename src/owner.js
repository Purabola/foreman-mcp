// Which Claude Code session owns a project's foreman work. The plugin claims a
// project with `snapshot.js own`; only the owner gets wakes and answer cards.
// File: ~/.foreman/owners/<projectKey>.json = { session, at }. The newest claim
// wins. The owner's watcher (src/watch.js) refreshes `at` every 30 s.
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";

export const OWNERS = path.join(C.HOME, "owners");
// An owner file older than this means no plugin is watching any more.
export const FRESH_MS = 2 * 60_000;

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const ownerFile = (project) => path.join(OWNERS, `${C.projectKey(real(project))}.json`);

export function readOwner(project) {
  const o = C.readJSON(ownerFile(project), null);
  return o && typeof o.session === "string" && typeof o.at === "string" ? { session: o.session, at: o.at } : null;
}

// True when a session owns the project and its file was refreshed in the last 2 minutes.
export function ownerFresh(project, at = Date.now()) {
  const o = readOwner(project);
  if (!o) return false;
  const t = Date.parse(o.at);
  return Number.isFinite(t) && at - t < FRESH_MS;
}

export function claim(project, session) {
  fs.mkdirSync(OWNERS, { recursive: true });
  const o = { session, at: C.now() };
  C.writeJSON(ownerFile(project), o);
  return o;
}

// Heartbeat: refresh `at` if this session still holds the claim.
export function refresh(project, session) {
  const o = readOwner(project);
  if (!o || o.session !== session) return false;
  claim(project, session);
  return true;
}

// Drop the claim only if this session holds it. Returns true when dropped.
export function drop(project, session) {
  const o = readOwner(project);
  if (!o || o.session !== session) return false;
  fs.rmSync(ownerFile(project), { force: true });
  return true;
}
