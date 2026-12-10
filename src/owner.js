// Which Claude Code session owns a project's foreman work. The plugin claims a
// project with `snapshot.js own`; only the owner gets wakes and answer cards.
// File: ~/.foreman/owners/<projectKey>.json = { session, at, aliases? }. The
// newest claim wins. The owner's watcher (src/watch.js) refreshes `at` every 30 s.
// aliases: earlier ids of the same Claude Code process. /clear and a resume give
// the session a new id, but an MCP server started before keeps the old id in its
// environment and stamps it on the tasks it creates, so the plugin's claim
// covers every id the process had (ownerCovers).
import fs from "node:fs";
import path from "node:path";
import * as C from "./core.js";

export const OWNERS = path.join(C.HOME, "owners");
// An owner file older than this means no plugin is watching any more.
export const FRESH_MS = 2 * 60_000;
export const MAX_ALIASES = 10;

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const ownerFile = (project) => path.join(OWNERS, `${C.projectKey(real(project))}.json`);

const cleanAliases = (list, session) => [...new Set((Array.isArray(list) ? list : [])
  .filter((a) => typeof a === "string" && a && a !== session))].slice(-MAX_ALIASES);

export function readOwner(project) {
  const o = C.readJSON(ownerFile(project), null);
  if (!o || typeof o.session !== "string" || typeof o.at !== "string") return null;
  const aliases = cleanAliases(o.aliases, o.session);
  return aliases.length ? { session: o.session, at: o.at, aliases } : { session: o.session, at: o.at };
}

// True when owner `o` (readOwner's value) is `session`, under its id or an alias.
export function ownerCovers(o, session) {
  if (!o || !session) return false;
  return o.session === session || (Array.isArray(o.aliases) && o.aliases.includes(session));
}

// True when a session owns the project and its file was refreshed in the last 2 minutes.
export function ownerFresh(project, at = Date.now()) {
  const o = readOwner(project);
  if (!o) return false;
  const t = Date.parse(o.at);
  return Number.isFinite(t) && at - t < FRESH_MS;
}

export function claim(project, session, aliases = []) {
  fs.mkdirSync(OWNERS, { recursive: true });
  const list = cleanAliases(aliases, session);
  const o = { session, at: C.now(), ...(list.length ? { aliases: list } : {}) };
  C.writeJSON(ownerFile(project), o);
  return o;
}

// Heartbeat: refresh `at` (aliases kept) if this session still holds the claim.
export function refresh(project, session) {
  const o = readOwner(project);
  if (!o || o.session !== session) return false;
  claim(project, session, o.aliases || []);
  return true;
}

// Drop the claim only if this session holds it. Returns true when dropped.
export function drop(project, session) {
  const o = readOwner(project);
  if (!o || o.session !== session) return false;
  fs.rmSync(ownerFile(project), { force: true });
  return true;
}
