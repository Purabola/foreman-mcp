// Shared state for foreman. Everything lives in files under ~/.foreman so the
// planner MCP (in Claude Code) and builder MCPs (in OpenCode) can be separate
// processes with no daemon.
import { rulesBlock } from "./rules.js";
import { checklistBlock } from "./checklists.js";
import * as RV from "./review.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";

export const HOME = process.env.FOREMAN_HOME || path.join(os.homedir(), ".foreman");
export const TASKS = path.join(HOME, "tasks");
export const INBOX = path.join(HOME, "inbox");   // events waiting for the planner
export const LOG = path.join(HOME, "log.jsonl"); // every message, for `foreman tail`
export const CLAIMS = path.join(HOME, "claims");
// Visual-review critic runs (src/review.js). They live outside tasks/ so no
// task list, queue, parallel count or dashboard treats them as builders.
export const CRITICS = path.join(HOME, "critics");
for (const d of [TASKS, INBOX, CLAIMS, CRITICS]) fs.mkdirSync(d, { recursive: true });

const CLI_DIR = path.join(os.homedir(), "Library/Application Support/ai.opencode.desktop/cli");
const newestCli = () => {
  let versions = [];
  try { versions = fs.readdirSync(CLI_DIR); } catch { return ""; }
  const v = versions.filter((d) => fs.existsSync(path.join(CLI_DIR, d, "opencode-cli")))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
  return v ? path.join(CLI_DIR, v, "opencode-cli") : "";
};
// The CLI to run right now: FOREMAN_OPENCODE wins, then the newest install. An
// OpenCode update deletes the version folder a long-running process started
// with, so every run resolves the path again instead of keeping one from import
// (which spawned a deleted binary and exited 127).
export const opencodePath = () => process.env.FOREMAN_OPENCODE || newestCli();
// Kept for compatibility: the path as it was at import time. Internal code uses
// opencodePath().
export const OPENCODE = opencodePath();

// The background server is what makes steering, interrupting and the context
// read work, so a builder must not run against a transient in-process server.
// `opencode run` does not start the persistent service by itself; it only
// spawns a throwaway server for that one run. Status prints the URL when the
// service is up and "stopped" otherwise, both with exit code 0.
export function ensureService() {
  const cli = opencodePath();
  if (!cli) return false;
  const call = (args) => {
    try {
      return execFileSync(cli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 }).trim();
    } catch { return ""; }
  };
  if (/^https?:\/\//.test(call(["service", "status"]))) return true;
  call(["service", "start"]);
  return /^https?:\/\//.test(call(["service", "status"]));
}
// ── which provider bills a builder ──
//
// Both routes run the same model, DeepSeek V4.1 Flash 1017. "go" bills the
// OpenCode Go subscription; "deepseek" bills the user's own DeepSeek API key
// (OpenCode's built-in deepseek provider, not OrcaRouter or OpenRouter).
// In "auto" a builder run uses the DeepSeek API off-peak, when DeepSeek charges
// half, and OpenCode Go in DeepSeek's peak hours. The route is chosen when a
// run starts (or restarts after a reply), so a run that crosses a boundary
// keeps the route it started with. FOREMAN_MODEL, when set, overrides all of it.
// "ember" runs Meta's Muse Ember 1.1 on the user's Meta API key instead (no
// peak hours). Chosen as the default on 2026-12-10 after the builder bench and
// a Ballast foreman run (bench/builders, docs in the benchmark notes).
export const ROUTES = {
  go: "opencode-go/deepseek-v4.1-flash",
  deepseek: "deepseek/deepseek-flash",
  ember: "meta/muse-ember-1.1",
};
export const ROUTER_MODES = ["auto", "go", "deepseek", "ember"];
// Reasoning effort for every builder run, as OpenCode's model#variant. Both
// providers offer low/high/max (DeepSeek also none); without a variant each
// provider used its own default, so the two routes could think differently.
// FOREMAN_BUILDER_VARIANT="" turns the pin off.
export const BUILDER_VARIANT = process.env.FOREMAN_BUILDER_VARIANT ?? "high";
const withVariant = (model) => (BUILDER_VARIANT && !model.includes("#") ? `${model}#${BUILDER_VARIANT}` : model);
export const baseModel = (model) => model.split("#")[0];
// Per-task effort the planner may pick (delegate's `effort`). A task without
// one gets BUILDER_VARIANT.
export const BUILDER_EFFORTS = ["low", "high", "max"];
// The highest per-task effort a builder actually runs at. Tested on Muse Ember
// 1.1 (2026-12-09, bench/builders, 2 logic tasks x 2 reps, blind Opus judge):
// max beat high in all 4 pairs, by 1-4 of 40 points (exact integer time maths,
// stricter input checks, broader tests), with the same hidden-test score and
// about 1.7x the time and 2.5x the reasoning on the larger task. xhigh scored
// the same as high. In all three Ballast runs the planner gave max to the core
// engine, the longest task of the run; in two of them the next wave waited for
// it. So max runs as high unless FOREMAN_EFFORT_CAP=max. A variant pinned in
// FOREMAN_MODEL or a task's model is kept when the task has no effort of its own.
export const EFFORT_CAP = BUILDER_EFFORTS.includes(process.env.FOREMAN_EFFORT_CAP) ? process.env.FOREMAN_EFFORT_CAP : "high";
export function cappedEffort(effort, cap = EFFORT_CAP) {
  if (!effort) return effort;
  const rank = (e) => BUILDER_EFFORTS.indexOf(e);
  return rank(effort) > rank(cap) ? cap : effort;
}
// DeepSeek's peak hours, from api-docs.deepseek.com/quick_start/pricing
// (read 2026-12-08): 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday. All
// other hours are off-peak, weekends included. Chinese public holidays are
// off-peak too; foreman does not know them and treats them as normal days.
export const DEEPSEEK_PEAK_UTC = [
  { start: 60, end: 240 },
  { start: 360, end: 600 },
];
const routerFile = () => path.join(HOME, "router.json");

export function routerSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(routerFile(), "utf8"));
    if (ROUTER_MODES.includes(saved?.mode)) return { mode: saved.mode };
  } catch { /* no file yet: the default */ }
  // Muse Ember is the default route since 2026-12-10 (see ROUTES).
  return { mode: "ember" };
}

export function setRouterMode(mode) {
  if (!ROUTER_MODES.includes(mode)) throw new Error(`router mode must be one of ${ROUTER_MODES.join(", ")}`);
  fs.mkdirSync(HOME, { recursive: true });
  writeFileAtomic(routerFile(), JSON.stringify({ mode }, null, 2) + "\n");
  log("FOREMAN", "-", "router", `builder route set to ${mode}`);
  return routerState();
}

// True inside DeepSeek's peak hours.
export function isDeepseekPeak(at = Date.now()) {
  const d = new Date(at);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  return DEEPSEEK_PEAK_UTC.some((w) => minute >= w.start && minute < w.end);
}

// The next moment the peak state flips, scanning forward minute by minute's
// boundaries (window edges and midnights), at most 8 days ahead.
export function nextPeakChange(at = Date.now()) {
  const now = isDeepseekPeak(at);
  const edges = [0, ...DEEPSEEK_PEAK_UTC.flatMap((w) => [w.start, w.end])];
  const dayStart = Date.UTC(new Date(at).getUTCFullYear(), new Date(at).getUTCMonth(), new Date(at).getUTCDate());
  for (let day = 0; day < 9; day += 1) {
    for (const minute of edges) {
      const t = dayStart + day * 86_400_000 + minute * 60_000;
      if (t > at && isDeepseekPeak(t) !== now) return t;
    }
  }
  return null;
}

export function routeFor(mode, at = Date.now()) {
  if (mode === "go" || mode === "deepseek" || mode === "ember") return mode;
  return isDeepseekPeak(at) ? "go" : "deepseek";
}

export function routeOfModel(model) {
  if (baseModel(model) === ROUTES.go) return "go";
  if (baseModel(model) === ROUTES.deepseek) return "deepseek";
  if (baseModel(model) === ROUTES.ember) return "ember";
  return null;
}

// The model a builder run started now should use. A task's own `effort`
// replaces any variant; without one the default pin (or none) applies.
export function builderModel(at = Date.now(), effort = null, pinned = null) {
  const model = pinned || process.env.FOREMAN_MODEL || ROUTES[routeFor(routerSettings().mode, at)];
  const e = cappedEffort(effort);
  return e ? `${baseModel(model)}#${e}` : withVariant(model);
}

// ── what a builder would cost on the DeepSeek API ──
//
// OpenCode Go is a subscription, so its runs report $0. To compare routes the
// planner sees the API-equivalent price too. USD per million tokens for
// DeepSeek V4.1 Flash, from api-docs.deepseek.com/quick_start/pricing (read
// 2026-12-08), off-peak rates; peak hours cost 2x. Reasoning tokens are billed
// as output. `input` is the cache-miss input.
export const BUILDER_PRICES = { input: 0.15, output: 0.60, cacheRead: 0.003, cacheWrite: 0 };
// Muse Ember 1.1 on the Meta API: foreman has no published price for it yet,
// so its runs get no API estimate (null). Fill this in when the price is known.
export const MUSE_EMBER_PRICES = null;
// The price table of each route. Both DeepSeek routes run the same model, so
// "go" is priced as what it would cost on the DeepSeek API.
export const ROUTE_PRICES = { deepseek: BUILDER_PRICES, go: BUILDER_PRICES, ember: MUSE_EMBER_PRICES };
export const pricesFor = (route) => (route ? ROUTE_PRICES[route] ?? null : null);

// The API price of `tokens` on `route`, in USD; 0 when the route has no known
// price. `at` (a time, when known) is the run's start: DeepSeek charges 2x in
// its peak hours. The one-argument call is the old DeepSeek off-peak price.
export function apiCost(tokens = {}, route = "deepseek", at = null) {
  const p = pricesFor(route);
  if (!p) return 0;
  const t = tokens || {};
  const out = (t.output || 0) + (t.reasoning || 0);
  const base = ((t.input || 0) * p.input + out * p.output + (t.cacheRead || 0) * p.cacheRead
    + (t.cacheWrite || 0) * p.cacheWrite) / 1e6;
  const when = at == null ? NaN : typeof at === "number" ? at : Date.parse(at);
  return p === BUILDER_PRICES && Number.isFinite(when) && isDeepseekPeak(when) ? base * 2 : base;
}

const anyTokens = (t = {}) => Object.values(t || {}).some((n) => n > 0);

// "$0.0123", or for a $0 run that used tokens a note in brackets: on "go" (a
// subscription) "$0.0000 (Go plan; ≈$0.0213 at API prices)", on "deepseek"
// "reported $0", on other routes the route name ("custom model" without one),
// with no estimate when the route's price is unknown. `ev` is events() output
// or any { cost, tokens }; `at` is the run's start, when known.
export function costText(ev, route = "go", at = null) {
  const reported = `$${(ev.cost || 0).toFixed(4)}`;
  if (ev.cost > 0 || !anyTokens(ev.tokens)) return reported;
  const label = route === "go" ? "Go plan" : route === "deepseek" ? "reported $0" : route || "custom model";
  if (!pricesFor(route)) return `${reported} (${label}; no API price known)`;
  return `${reported} (${label}; ≈$${apiCost(ev.tokens, route, at).toFixed(4)} at API prices)`;
}

// The route a task's (or critic's) runs went through: meta.route, set by every
// run. A task from before the router has none and ran on OpenCode Go (the only
// provider then); one with a model but no route is judged by the model. Null
// for a custom model.
export function taskRoute(m) {
  if (!m) return null;
  if (m.route !== undefined) return m.route;
  if (m.model) return routeOfModel(m.model);
  return "go";
}

// Runs priced each at its own route: [{ route, cost, tokens }]. Builder and
// critic runs can go through different routes (a critic starts later, maybe
// after the router switched). { cost: reported dollars, api: the API-price
// estimate of the $0 runs that used tokens, unknown: such runs with no known
// price, free: how many $0 runs used tokens }.
export function runsCost(runs) {
  const out = { cost: 0, api: 0, unknown: 0, free: 0 };
  for (const r of runs || []) {
    out.cost += r.cost || 0;
    if (r.cost > 0 || !anyTokens(r.tokens)) continue;
    out.free += 1;
    if (pricesFor(r.route)) out.api += apiCost(r.tokens, r.route, r.at ?? null);
    else out.unknown += 1;
  }
  return out;
}

// costText for several runs: the same text as costText when they share one
// route, else the reported sum with the estimate of the $0 runs.
export function runsCostText(runs) {
  const list = runs || [];
  const routes = [...new Set(list.map((r) => r.route ?? null))];
  if (routes.length <= 1) {
    const tokens = {};
    for (const r of list) for (const [k, n] of Object.entries(r.tokens || {})) tokens[k] = (tokens[k] || 0) + (n || 0);
    return costText({ cost: list.reduce((s, r) => s + (r.cost || 0), 0), tokens }, routes[0] ?? null);
  }
  const c = runsCost(list);
  const reported = `$${c.cost.toFixed(4)}`;
  if (!c.free) return reported;
  const parts = [`${c.free} $0 run${c.free > 1 ? "s" : ""}`];
  if (c.api > 0) parts.push(`≈$${c.api.toFixed(4)} at API prices`);
  if (c.unknown) parts.push(`${c.unknown} with no API price known`);
  return `${reported} (${parts.join("; ")})`;
}

// What the dashboard shows: the mode, the route a run started now would get,
// and when auto mode switches next.
export function routerState(at = Date.now()) {
  const { mode } = routerSettings();
  const pinned = process.env.FOREMAN_MODEL || null;
  return {
    mode,
    route: pinned ? routeOfModel(pinned) : routeFor(mode, at),
    model: builderModel(at),
    pinnedByEnv: Boolean(pinned),
    peakNow: isDeepseekPeak(at),
    nextSwitchAt: mode === "auto" && !pinned ? nextPeakChange(at) : null,
  };
}

// Kept for readers that want one name: the model a run would start with now.
export const MODEL = builderModel();
// No limit unless FOREMAN_MAX_PARALLEL is set to a positive number.
export const MAX_PARALLEL = Number(process.env.FOREMAN_MAX_PARALLEL) > 0 ? Number(process.env.FOREMAN_MAX_PARALLEL) : Infinity;
// The context window a builder gets. DeepSeek V4.1 Flash on OpenCode Go has a
// ~1M window and compacts only near 850k, so a long task would carry a window
// nobody wants to pay for: the cap makes OpenCode compact long before that.
// 0 or less turns the cap off.
export const BUILDER_CONTEXT = Number(process.env.FOREMAN_BUILDER_CONTEXT || 400_000);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => new Date().toISOString();
export const readJSON = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
// Write `text` to `f` through a temp file of this writer's own, then rename.
// One shared temp name let two writers mix or lose each other's files.
export function writeFileAtomic(f, text) {
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text);
  try { fs.renameSync(tmp, f); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}
export const writeJSON = (f, v) => writeFileAtomic(f, JSON.stringify(v, null, 2));

export function log(from, to, kind, text, extra = {}) {
  fs.appendFileSync(LOG, JSON.stringify({ t: now(), from, to, kind, text, ...extra }) + "\n");
}
export function inbox(task, kind, data) {
  const id = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  writeJSON(path.join(INBOX, `${id}.json`), { id, task, kind, t: now(), ...data });
}

// Critic ids start with "crit_" (review.CRITIC_PREFIX; a literal here because
// core.js and review.js import each other).
export const taskDir = (id) => path.join(String(id).startsWith("crit_") ? CRITICS : TASKS, id);
export const meta = (id) => readJSON(path.join(taskDir(id), "meta.json"));
// Patch a task's meta. A task without a meta.json is an error: writing the
// patch alone made a broken task out of nothing.
// Every patch is a short critical section under tasks/<id>/meta.lock: the
// newest meta is read inside the lock, so a builder's report_progress can no
// longer write an older copy over a planner's change (a lost stopReason).
export const setMeta = (id, patch) => {
  const file = path.join(taskDir(id), "meta.json");
  const lock = takeMetaLock(taskDir(id));
  try {
    const old = meta(id);
    if (!old) throw new Error(`unknown task ${id}`);
    const m = { ...old, ...patch };
    writeJSON(file, m);
    return m;
  } finally { if (lock) releaseMetaLock(lock); }
};

// The meta lock. A separate name from settle/start/queue locks, held only
// inside setMeta (which never calls itself), so it cannot deadlock with them.
// A lock older than META_LOCK_STALE_MS, or whose holder pid is dead, is taken
// over. Waiting is a short synchronous backoff; setMeta stays synchronous.
const META_LOCK_STALE_MS = Number(process.env.FOREMAN_META_LOCK_STALE_MS) > 0 ? Number(process.env.FOREMAN_META_LOCK_STALE_MS) : 5000;
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };

// Returns { file, token } when taken, or null when no lock can be made (a
// missing task folder, no permission): then setMeta behaves as it did before.
function takeMetaLock(dir) {
  const file = path.join(dir, "meta.lock");
  const token = `${process.pid} ${crypto.randomBytes(6).toString("hex")}`;
  const end = Date.now() + META_LOCK_STALE_MS * 2 + 1000;
  let wait = 2;
  for (;;) {
    let fd;
    try { fd = fs.openSync(file, "wx"); }
    catch (e) {
      if (e.code !== "EEXIST") return null;
      if (takeOverStaleMetaLock(file)) continue;
      if (Date.now() >= end) return null; // never wait forever: write unlocked
      sleepSync(wait);
      wait = Math.min(wait * 2, 50);
      continue;
    }
    try { fs.writeSync(fd, token); } catch {} finally { fs.closeSync(fd); }
    return { file, token };
  }
}

// Remove a stale meta lock. The lock is renamed to a private name first, so
// two waiters cannot both remove it; when the rename caught a newer lock than
// the one judged stale, it is put back. Returns true when the caller may retry.
function takeOverStaleMetaLock(file) {
  let st, text;
  try { st = fs.statSync(file); text = fs.readFileSync(file, "utf8").trim(); }
  catch (e) { return e.code === "ENOENT"; }
  const age = Date.now() - st.mtimeMs;
  const pid = Number(text.split(" ")[0]);
  const deadHolder = Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid);
  if (age < META_LOCK_STALE_MS && !deadHolder) return false;
  const aside = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.stale`;
  try { fs.renameSync(file, aside); } catch { return true; } // someone else moved it
  try {
    if (fs.statSync(aside).ino !== st.ino) {
      try { fs.linkSync(aside, file); } catch {}
    }
  } catch {}
  fs.rmSync(aside, { force: true });
  return true;
}

// Release only our own lock: a slow holder whose lock was taken over must not
// remove the new holder's.
function releaseMetaLock({ file, token }) {
  try { if (fs.readFileSync(file, "utf8").trim() === token) fs.rmSync(file, { force: true }); } catch {}
}
export const allTasks = () => fs.readdirSync(TASKS).map(meta).filter(Boolean);

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).trim();
}
// The paths `git status --porcelain` lists in `cwd` (limited to `pathspec`
// when given). Read with -z and not through git(), whose trim() would eat the
// first entry's leading status space and shift its path by one character;
// -z also leaves names unquoted. A rename or copy gives its new path. Throws
// on a git failure.
export function statusPaths(cwd, ...pathspec) {
  const out = execFileSync("git", ["status", "--porcelain", "-z", ...(pathspec.length ? ["--", ...pathspec] : [])],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  const parts = out.split("\0");
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    paths.push(e.slice(3));
    if (e[0] === "R" || e[0] === "C") i += 1; // the old path follows as its own entry
  }
  return paths;
}
// The project root for `dir`: the top level of the checkout that holds it.
// A linked worktree (`git worktree add`, e.g. <repo>/.claude/worktrees/x) is
// its own project: builders branch from its HEAD and merges land on its branch.
// Taking the parent of --git-common-dir mapped such a worktree to the main
// checkout, so a planner's work landed on the wrong branch. Only a foreman
// builder worktree (<project>/.foreman/wt/<id>) maps back to its project.
// Throws a plain message when there is no usable repo.
export function repoRoot(dir) {
  let root;
  try { root = git(dir, "rev-parse", "--show-toplevel"); }
  catch { throw new Error(repoSetupHint(dir)); }
  const marker = `${path.sep}.foreman${path.sep}wt${path.sep}`;
  const at = root.indexOf(marker);
  if (at > 0) root = root.slice(0, at);
  try { git(root, "rev-parse", "--verify", "-q", "HEAD"); }
  catch { throw new Error(repoSetupHint(root, "no-commits")); }
  return root;
}

// The message Claude (the planner) follows when a folder has no usable repo:
// set one up itself, then retry. `kind` is "not-a-repo", "no-commits",
// "missing" or "not-project"; without one it is detected from `dir` ("" when
// `dir` is a repo with a commit). A missing folder and the home/top-level
// folders (~/Downloads and the like, exactly those paths) never get git advice.
export function repoSetupHint(dir, kind) {
  const shown = String(dir ?? "").replace(/\/+$/, "") || (dir ? "/" : "");
  const notProject = (d) => {
    if (!d) return false;
    const r = path.resolve(d);
    const home = os.homedir();
    return [home, ...["Downloads", "Desktop", "Documents"].map((n) => path.join(home, n))].some((p) => path.resolve(p) === r);
  };
  const projectText = `${shown} is not a project folder. Create or pick a project folder (for example ${shown}/<name>), set up git there, and pass it as project.`;
  const k = String(kind ?? "").toLowerCase();
  const wanted = k.includes("commit") || k.includes("empty") || k.includes("unborn") ? "no-commits"
    : k.includes("missing") || k.includes("exist") || k.includes("no-dir") ? "missing"
    : k.includes("project") || k.includes("home") || k.includes("top") ? "not-project"
    : k.includes("repo") || k.includes("git") ? "not-a-repo" : null;
  if (wanted === "not-project" || (wanted && notProject(shown))) return projectText;
  if (wanted === "missing") return `${shown} does not exist. Create or pick an existing project folder, then try again.`;
  if (wanted === "no-commits") return `The repository at ${shown} has no commits yet, and foreman needs one (builders work in git worktrees). Set it up now, then call this tool again: add a .gitignore for this project (dependencies, build output, caches, .env and other secrets, .foreman/); \`git add -A\` and \`git commit -m "Initial commit"\`. Check \`git status\` first: do not commit secrets or large binaries. Tell the user in one line that you made the first commit.`;
  if (wanted === "not-a-repo") return `${shown} is not a git repository, and foreman needs one (builders work in git worktrees). Set it up now, then call this tool again: run \`git init\` in ${shown}; add a .gitignore for this project (dependencies, build output, caches, .env and other secrets, .foreman/); \`git add -A\` and \`git commit -m "Initial commit"\`. Check \`git status\` first: do not commit secrets or large binaries. Tell the user in one line that you created the repository.`;
  // No kind given: detect from the folder.
  if (notProject(shown)) return projectText;
  if (!shown || !fs.existsSync(shown)) return `${shown} does not exist. Create or pick an existing project folder, then try again.`;
  let root;
  try { root = git(shown, "rev-parse", "--show-toplevel"); }
  catch { return repoSetupHint(shown, "not-a-repo"); }
  const marker = `${path.sep}.foreman${path.sep}wt${path.sep}`;
  const at = root.indexOf(marker);
  if (at > 0) root = root.slice(0, at);
  try { git(root, "rev-parse", "--verify", "-q", "HEAD"); } catch { return repoSetupHint(root, "no-commits"); }
  return "";
}

// The branch checked out at `cwd`, or null on a detached HEAD.
export function currentBranch(cwd) {
  try { return git(cwd, "symbolic-ref", "-q", "--short", "HEAD") || null; } catch { return null; }
}

// Why a task's work cannot be merged into the checkout at its project path, or
// null when it can. The merge goes to the branch checked out there; foreman
// refuses when that target is not clear instead of guessing.
export function mergeTargetProblem(m) {
  const head = currentBranch(m.project);
  if (!head) return `the checkout at ${m.project} is on a detached HEAD, so there is no branch to merge into. Check out the branch the work belongs on, then merge again.`;
  if (m.target && head !== m.target) return `the task started from branch ${m.target}, but the checkout at ${m.project} is now on ${head}. Check out ${m.target} there, or reply to the builder to rebase, then merge again.`;
  if (m.base) {
    try { git(m.project, "merge-base", "--is-ancestor", m.base, "HEAD"); }
    catch { return `${head} at ${m.project} no longer contains the task's base commit ${m.base.slice(0, 8)} (the branch was reset or rewritten). Reply to the builder to rebase on ${head}, or merge by hand.`; }
  }
  return null;
}

// True while the process `pid` exists (signal 0 only checks).
export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
export const projectKey = (p) => crypto.createHash("sha1").update(p).digest("hex").slice(0, 12);
export const clip = (s, n = 4000) => (s.length > n ? s.slice(0, n / 2) + `\n…[${s.length - n} chars cut]…\n` + s.slice(-n / 2) : s);

// ── the builder's context window ──
//
// OpenCode resolves its config per directory: the background service reads an
// opencode.json in the folder a session runs in (checked with OpenCode v2.4.6).
// Its own env config (OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT) is read when the
// service starts, so it cannot be set for one run. A builder therefore gets a
// small opencode.json in its worktree, and the file is added to that checkout's
// git exclude so commitWorktree never commits it.
//
// The user's ~/.config/opencode/opencode.json is never touched, and neither is
// the main checkout: scout tasks run there, read-only, uncapped.
export const BUILDER_CONFIG = "opencode.json";

// The config that lowers the model's window. Only the limit is set, so every
// other setting still comes from the user's own config. It covers every route
// (and FOREMAN_MODEL and the task's own model when set), so the file stays the
// same when a task's next run takes another route.
export function builderConfigText(limit = BUILDER_CONTEXT, taskModel = null) {
  const providers = {};
  const models = [...Object.values(ROUTES)];
  for (const extra of [process.env.FOREMAN_MODEL, taskModel]) {
    const pinned = extra ? baseModel(extra) : null;
    if (pinned && !models.includes(pinned)) models.push(pinned);
  }
  for (const full of models) {
    const slash = full.indexOf("/");
    const provider = slash > 0 ? full.slice(0, slash) : "opencode";
    const model = slash > 0 ? full.slice(slash + 1) : full;
    providers[provider] ??= { models: {} };
    providers[provider].models[model] = { limit: { context: limit } };
  }
  return JSON.stringify({ providers }, null, 2) + "\n";
}

// True when `name` is in this checkout's exclude file (the per-worktree one).
export function excludedFromCommit(cwd, name = BUILDER_CONFIG) {
  try {
    const file = excludePath(cwd);
    return fs.readFileSync(file, "utf8").split("\n").some((line) => line.trim() === name);
  } catch {
    return false;
  }
}

function excludePath(cwd) {
  const file = git(cwd, "rev-parse", "--git-path", "info/exclude");
  return path.isAbsolute(file) ? file : path.join(cwd, file);
}

// Add one line to the exclude file git uses for `cwd`, unless it is there.
// `info/exclude` lives in the common git dir, so it covers the main checkout
// and every linked worktree of the repo alike.
export function addExclude(cwd, line) {
  if (excludedFromCommit(cwd, line)) return true;
  const file = excludePath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}

export const ignoreBuilderConfig = (cwd) => addExclude(cwd, BUILDER_CONFIG);

// A builder worktree has no node_modules of its own: without it a builder
// cannot run tests and goes searching the disk. Link the project's copy in.
// `/node_modules` (no trailing slash) is excluded because `node_modules/` in a
// .gitignore matches only directories, not a symlink, and the link must never
// reach a commit.
export function linkNodeModules(project, cwd) {
  let any = false;
  for (const rel of nodeModulesDirs(project)) {
    const src = path.join(project, rel);
    const dst = path.join(cwd, rel);
    // A nested one only where the worktree has that package (its package.json).
    if (rel !== "node_modules" && !fs.existsSync(path.join(path.dirname(dst), "package.json"))) continue;
    let own = null; // our link from an earlier start counts as linked
    try { own = fs.readlinkSync(dst) === src; } catch (e) { if (e.code !== "ENOENT") continue; }
    if (own === false) continue;
    if (own === null) fs.symlinkSync(src, dst, "dir");
    addExclude(cwd, `/${rel}`);
    // The return value (meta.linkedNodeModules) is about the root link,
    // which commitWorktree keeps out of commits.
    if (rel === "node_modules") any = true;
  }
  return any;
}

// The installed node_modules folders of a project, relative to its root: the
// root one and those of packages up to three folders down (bench/,
// bench/tasks/x/reference/, ...). Fresh worktrees have none of them, and a
// builder's first test run then fails on a missing package.
export function nodeModulesDirs(project, maxDepth = 4) {
  const out = [];
  const walk = (rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(path.join(project, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === ".git" || e.name === ".foreman") continue;
      const child = rel ? path.join(rel, e.name) : e.name;
      if (e.name === "node_modules") {
        if (!rel || fs.existsSync(path.join(project, rel, "package.json"))) out.push(child);
        continue;
      }
      if (e.name.startsWith(".") || depth >= maxDepth) continue;
      walk(child, depth + 1);
    }
  };
  walk("", 0);
  return out.sort();
}

// The folder for a reopened round: the round-1 path when it is free (merge
// removed that worktree), so the builder session's default directory stays
// valid; otherwise <id>-r<round>.
export function reopenPath(project, id, round) {
  const first = path.join(project, ".foreman", "wt", id);
  try { git(project, "worktree", "prune"); } catch {}
  return fs.existsSync(first) ? path.join(project, ".foreman", "wt", `${id}-r${round}`) : first;
}

// Give this builder the context cap, or explain in the log why it gets none.
export function applyBuilderContextCap(m) {
  if (!(BUILDER_CONTEXT > 0)) return "off";
  if (m.mode !== "build" || !m.cwd) return "not-build";
  const file = path.join(m.cwd, BUILDER_CONFIG);
  const text = builderConfigText(BUILDER_CONTEXT, m.pinnedModel || null);
  try {
    const tracked = git(m.cwd, "ls-files", "--", BUILDER_CONFIG, "opencode.jsonc").trim();
    if (tracked) {
      log("FOREMAN", m.id, "context", `no context cap: the project has its own ${tracked}`);
      return "project-own";
    }
    if (fs.existsSync(file)) {
      const current = fs.readFileSync(file, "utf8");
      if (current === text) { ignoreBuilderConfig(m.cwd); return "capped"; }
      // A file foreman wrote earlier (an older route list, another limit) is
      // rewritten; anything else is the builder's or the user's and is kept.
      if (!(excludedFromCommit(m.cwd) && isForemanConfig(current))) {
        log("FOREMAN", m.id, "context", `no context cap: ${BUILDER_CONFIG} in the worktree is not foreman's`);
        return "other-file";
      }
      fs.writeFileSync(file, text);
      log("FOREMAN", m.id, "context", `builder context cap rewritten at ${BUILDER_CONTEXT} tokens`);
      return "capped";
    }
    ignoreBuilderConfig(m.cwd);
    fs.writeFileSync(file, text);
    log("FOREMAN", m.id, "context", `builder context capped at ${BUILDER_CONTEXT} tokens`);
    return "capped";
  } catch (e) {
    log("FOREMAN", m.id, "context", `no context cap: ${String(e.message || e).slice(0, 200)}`);
    return "failed";
  }
}

// True when a file holds nothing but foreman's context limits:
// { providers: { <p>: { models: { <m>: { limit: { context } } } } } }.
export function isForemanConfig(text) {
  const only = (o, keys) => Boolean(o) && typeof o === "object" && !Array.isArray(o)
    && Object.keys(o).length > 0 && Object.keys(o).every((k) => keys.includes(k));
  try {
    const j = JSON.parse(text);
    if (!only(j, ["providers"])) return false;
    return Object.values(j.providers).every((p) => only(p, ["models"])
      && Object.values(p.models).every((mm) => only(mm, ["limit"]) && only(mm.limit, ["context"])));
  } catch { return false; }
}

// True when `dir` (the task's cwd by default) is inside the project's builder
// worktrees, <project>/.foreman/wt/<something>. Only there may a build task
// run or have processes killed: anywhere else is the user's own checkout.
export function inBuilderWorktrees(m, dir = m?.cwd) {
  if (!m?.project || typeof dir !== "string" || !dir) return false;
  const root = path.join(path.resolve(m.project), ".foreman", "wt") + path.sep;
  return path.resolve(dir).startsWith(root);
}

// Start (or continue) an OpenCode session for a task. Detached, so builders
// keep running if Claude Code restarts. Exit code goes to a file.
export function runBuilder(id, message) {
  const m = meta(id);
  if (!m) throw new Error(`unknown task ${id}`);
  const dir = taskDir(id);
  // A build task writes only in its own worktree on its own branch. Never run
  // one in the user's checkout (a failed task with cwd = project did that).
  if (m.mode === "build" && (!m.branch || !inBuilderWorktrees(m))) {
    throw new Error(`refusing to run build task ${id} outside its worktree (cwd ${m.cwd}, branch ${m.branch ?? "none"})`);
  }
  // A missing folder would make spawn emit an error with no exit file.
  if (m.cwd && !fs.existsSync(m.cwd)) throw new Error(`cannot run task ${id}: its folder ${m.cwd} does not exist`);
  // A task's own model pin wins over the env and the router, so a retry or
  // follow-up started by another foreman process (the dashboard, a planner)
  // keeps the model the task began with.
  const model = builderModel(Date.now(), m.effort, m.pinnedModel || null);
  const route = routeOfModel(model);
  // An older foreman file in the worktree (one provider, or fewer routes) is
  // rewritten by applyBuilderContextCap rather than left uncapped.
  applyBuilderContextCap(m);
  if (m.model !== model) log("FOREMAN", id, "route", `builder runs on ${route ?? model}${route ? ` (${model})` : ""}`);
  const args = ["run", "--format", "json", "--thinking", "--auto", "-m", model, "--agent", m.agent,
    "--session", m.session, "--title", `foreman ${id}: ${m.title}`, message];
  try { ensureService(); } catch { /* a builder can still try; it reports the failure itself */ }
  const out = fs.openSync(path.join(dir, "events.jsonl"), "a");
  fs.rmSync(path.join(dir, "exit"), { force: true });
  let child;
  try {
    child = spawn("/bin/sh", ["-c", '"$0" "$@"; echo $? > "$FOREMAN_EXIT"', opencodePath(), ...args], {
      cwd: m.cwd, detached: true, stdio: ["ignore", out, out],
      env: { ...process.env, FOREMAN_EXIT: path.join(dir, "exit") },
    });
  } finally { fs.closeSync(out); } // the child has its own copy
  // An unhandled 'error' event would end this whole process (the MCP server).
  // Record it as the run's exit instead, so the next sweep settles it.
  child.on("error", (e) => {
    try { fs.writeFileSync(path.join(dir, "exit"), `spawn error: ${e.message}`); } catch {}
    try { log("FOREMAN", id, "error", `spawn error: ${e.message}`); } catch {}
  });
  child.unref();
  const runs = [...(m.routes ?? []), { at: now(), model, route }];
  // Per-run flags start clean: the time budget counts from runStarted, so every
  // run (a queued follow-up, an auto-retry, a review send-back) gets its own
  // over-budget event.
  setMeta(id, { state: "running", pid: child.pid, exitReported: false, runStarted: now(), stallReported: null, budgetReported: null, model, route, routes: runs });
}

// ── talking to the OpenCode service directly ──
function ocApi(args, input) {
  return execFileSync(opencodePath(), ["api", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000, input });
}
export function interruptSession(session) {
  try { ocApi(["session.interrupt", "--param", `sessionID=${session}`]); return true; } catch { return false; }
}
// Put a message in front of a running builder before its next model call.
export function steer(session, text) {
  try { ocApi(["session.prompt", "--param", `sessionID=${session}`, "-d", JSON.stringify({ text, delivery: "steer" })]); return true; }
  catch { return false; }
}
// Kill processes whose working folder is inside `dir` (background jobs a
// builder left running, like `caffeinate &` or a dev server).
// A scout runs in the user's own project checkout, so "every process whose cwd
// is in that folder" includes the user's dev servers and shells: only build
// worktrees (owned by the builder alone) are swept for leftovers.
// A build task whose cwd is not in .foreman/wt/ is skipped too: that folder is
// the user's checkout, not the builder's.
export function killTaskOrphans(m) {
  return m && m.mode === "build" && inBuilderWorktrees(m) ? killOrphans(m.cwd) : [];
}

export function killOrphans(dir) {
  if (!dir) return [];
  const killed = [];
  for (const { pid } of processesIn(cwdTable(), dir)) {
    try { process.kill(pid, "SIGKILL"); killed.push(pid); } catch {}
  }
  return killed;
}

// Every process's working folder, from one lsof call: [{pid, cwd}].
function cwdTable() {
  let out = "";
  try { out = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 }); } catch (e) { out = e.stdout || ""; }
  const rows = []; let pid = null;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && pid) rows.push({ pid, cwd: line.slice(1) });
  }
  return rows;
}

// Processes foreman must never kill: OpenCode and Claude (judged by the
// executable's name, so a test whose arguments merely name a foreman-mcp or
// claude folder still counts), OpenCode run as a script by an interpreter
// (an npm install of opencode-ai runs as `node .../opencode run ...`: the
// script, the argument right after the interpreter, is OpenCode's or the
// configured FOREMAN_OPENCODE), foreman's own MCP server (node
// .../foreman-mcp/src/server.js, or the foreman-mcp bin), and the /bin/sh
// wrapper runBuilder starts (its script names $FOREMAN_EXIT).
const INTERPRETERS = /^(node|nodejs|bun|deno|python[\d.]*|ruby|perl)$/i;
const OPENCODE_SCRIPT = /(^|\/)opencode(-ai|-cli)?(\.[cm]?js)?$|\/node_modules\/opencode[\w-]*\//i;
export function protectedProcess(comm, args = "") {
  const exe = path.basename(String(comm || "").trim()).replace(/^-/, "");
  if (/opencode|claude/i.test(exe)) return true;
  const words = String(args).trim().split(/\s+/);
  if (INTERPRETERS.test(path.basename(words[0] || "")) || INTERPRETERS.test(exe)) {
    const script = words.slice(1).find((w) => !w.startsWith("-")) || "";
    if (script && (OPENCODE_SCRIPT.test(script) || isOpencodeCli(script))) return true;
  }
  return /FOREMAN_EXIT|(^|[\s/])foreman-mcp(\/src\/server\.js)?(\s|$)/.test(String(args));
}
// True when `file` is the OpenCode CLI foreman runs (FOREMAN_OPENCODE), by path or real path.
function isOpencodeCli(file) {
  const cli = opencodePath();
  if (!cli) return false;
  if (file === cli) return true;
  try { return fs.realpathSync(file) === fs.realpathSync(cli); } catch { return false; }
}

// The processes working in `dir`, with their age and command line; never the
// OpenCode service, our MCP server, or Claude itself.
function processesIn(rows, dir) {
  const out = [];
  for (const { pid, cwd } of rows) {
    if (pid === process.pid || !(cwd === dir || cwd.startsWith(dir + "/"))) continue;
    let head = "", args = "";
    // comm is last in its call, so a path with spaces stays whole.
    try {
      head = execFileSync("ps", ["-o", "etime=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
      args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch { continue; }
    const [, etime = "", comm = ""] = head.match(/^(\S+)\s+(.*)$/) || [];
    if (!comm || protectedProcess(comm, args)) continue;
    out.push({ pid, args: args || comm, seconds: etimeSeconds(etime) });
  }
  return out;
}

// pid -> {ppid, comm} for every process, from one ps call.
function processTree() {
  const tree = new Map();
  let out = "";
  try { out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 15000 }); } catch (e) { out = e.stdout || ""; }
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) tree.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
  }
  return tree;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"]);
// True when the process or one of its ancestors below the OpenCode process is
// a shell: a builder's command. A process OpenCode started directly (an MCP
// server) has no shell between them.
export function startedByShell(pid, tree) {
  for (let p = pid, hops = 0; p > 1 && hops < 32; hops += 1) {
    const row = tree.get(p);
    if (!row) return false;
    const name = path.basename(row.comm).replace(/^-/, "");
    if (/opencode/i.test(name)) return false;
    if (SHELLS.has(name)) return true;
    p = row.ppid;
  }
  return false;
}

// ps etime is [[dd-]hh:]mm:ss.
export function etimeSeconds(text) {
  const [days, rest] = String(text).includes("-") ? String(text).split("-") : ["0", String(text)];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h, m, sec] = parts;
  const total = Number(days) * 86400 + h * 3600 + m * 60 + sec;
  return Number.isFinite(total) ? total : 0;
}

// ── long shell commands ──
// Builders must keep every shell command under 120 s (builder.md) but do not
// always: transcripts show 180, 245 and three 300 s hangs. A command still
// running in a build worktree after SHELL_MAX_S is killed, and the builder is
// told why, so a hung test costs minutes instead of a quarter hour. Checked
// from sweepExits at most every 20 s. FOREMAN_SHELL_MAX_S=0 turns it off.
// A task may raise its own limit (delegate's `command_max_s`, stored as
// `commandMaxS` in meta) for projects whose full build or test run takes
// longer than the default (Swift/Xcode, big monorepos).
export const SHELL_MAX_S = Number(process.env.FOREMAN_SHELL_MAX_S ?? 150);
export const COMMAND_MAX_S_MIN = 30;
export const COMMAND_MAX_S_MAX = 900;

// The validated per-task command limit, or null when unset or not a valid
// integer in range. createTask rejects invalid values; this also guards a
// hand-edited meta.json.
export function validCommandMaxS(m) {
  const n = m?.commandMaxS;
  return Number.isInteger(n) && n >= COMMAND_MAX_S_MIN && n <= COMMAND_MAX_S_MAX ? n : null;
}
// The limit the watchdog applies to a task: its own `commandMaxS` when set,
// else SHELL_MAX_S. 0 means the watchdog is off entirely (FOREMAN_SHELL_MAX_S=0).
export function commandLimitS(m) {
  if (!(SHELL_MAX_S > 0)) return 0;
  return validCommandMaxS(m) ?? SHELL_MAX_S;
}
// The line a task with its own limit gets in its first prompt, replacing the
// usual 120 s rule. "" when the task has no limit of its own.
export function commandLimitLine(m) {
  const n = validCommandMaxS(m);
  if (!n) return "";
  return `Command limit for this task: ${n} s per shell command (this replaces the 120 s rule in your instructions). Pass a matching timeout to your shell tool (${n * 1000} ms) and wrap test runs in timeout ${n - 30}.`;
}
function checkedCommandMaxS(v) {
  if (v === undefined || v === null) return null;
  if (!Number.isInteger(v) || v < COMMAND_MAX_S_MIN || v > COMMAND_MAX_S_MAX) {
    throw new Error(`command_max_s must be an integer between ${COMMAND_MAX_S_MIN} and ${COMMAND_MAX_S_MAX}`);
  }
  return v;
}
let lastLongCheck = 0;
export function killLongCommands(tasks, { force = false } = {}) {
  if (!(SHELL_MAX_S > 0)) return [];
  if (!force && Date.now() - lastLongCheck < 20_000) return [];
  const builds = tasks.filter((m) => m.mode === "build" && m.state === "running" && m.cwd && inBuilderWorktrees(m));
  if (!builds.length) return [];
  lastLongCheck = Date.now();
  const rows = cwdTable();
  const tree = processTree();
  const killed = [];
  for (const m of builds) {
    // Only commands a shell started: OpenCode also starts long-lived MCP
    // servers in the worktree (seen: filmcraft-cli mcp), which must live as
    // long as the session.
    const limit = commandLimitS(m);
    const old = processesIn(rows, m.cwd).filter((p) => p.seconds > limit && startedByShell(p.pid, tree));
    if (!old.length) continue;
    for (const p of old) { try { process.kill(p.pid, "SIGKILL"); killed.push({ task: m.id, ...p }); } catch {} }
    const list = old.map((p) => `${p.pid} (${Math.round(p.seconds)} s): ${p.args.slice(0, 160)}`).join("; ");
    log("FOREMAN", m.id, "killed", `commands over ${limit} s: ${list}. The planner can raise this task's limit with command_max_s.`);
    const cap = validCommandMaxS(m) ?? 120;
    const text = `Foreman stopped commands that ran over ${limit} s in your worktree: ${list}. No shell command may run longer than ${cap} s. If it was a test run, a test hangs: write the output to a file, read its tail, and run tests one at a time (-g) to find it. The planner can raise this task's limit with command_max_s.`;
    if (!steer(m.session, `ARCHITECT NOTE for task ${m.id} (read it, adjust your work, then carry on): ${text}`)) addNote(m.id, text, "note");
  }
  return killed;
}
const exitFile = (id) => path.join(taskDir(id), "exit");
// Stop a builder for real: interrupt the session in the service, kill our
// client process group and leftover background jobs, then record the exit.
export async function stopTask(id, why = "stopped", graceMs = 3000) {
  const m = meta(id); if (!m) return "unknown task";
  if (m.state !== "running") return `${id} is ${m.state}, not running`;
  // Record the reason first: a sweep that sees the exit file during the grace
  // period must take this as a stop, not a crash (no restart, no retry).
  setMeta(id, { stopReason: why });
  const interrupted = interruptSession(m.session);
  if (m.pid) { try { process.kill(-m.pid, "SIGTERM"); } catch {} }
  for (let i = 0; i < graceMs / 300 && !fs.existsSync(exitFile(id)); i++) await sleep(300);
  const orphans = finishStop(m, why);
  const after = meta(id);
  if (after.state === "running" && !after.exitReported) { settleExit(after); scheduleQueue(); }
  return `Stopped ${id}${interrupted ? " (session interrupted)" : ""}${orphans.length ? `, killed ${orphans.length} leftover background process(es)` : ""}. Its work so far is kept; reply() continues it.`;
}

// The second half of a stop, after the grace period: kill what is left and
// record the exit. Synchronous so a sweep can use it (the scout time limit).
function finishStop(m, why) {
  if (m.pid) { try { process.kill(-m.pid, "SIGKILL"); } catch {} }
  const orphans = killTaskOrphans(m);
  if (!fs.existsSync(exitFile(m.id))) fs.writeFileSync(exitFile(m.id), why);
  setMeta(m.id, { stopReason: why });
  log("OPUS", m.id, "stopped", `${why}${orphans.length ? ` (killed ${orphans.length} leftover process${orphans.length > 1 ? "es" : ""})` : ""}`);
  return orphans;
}

// ── time budgets (max_minutes) ──
//
// A scout that runs past its limit is stopped and its last words become its
// result: a scout only reads, so partial findings are worth more than waiting.
// A build task is never killed for time (it may be mid-edit); the planner gets
// one STALLED-style event instead. Checked by sweepExits, so wait_any and
// status enforce it without a separate process.
export const SCOUT_MAX_MINUTES = 10;

function overBudget(m) {
  const limit = Number(m.max_minutes);
  if (!(limit > 0)) return false;
  // Every mode is judged from the current run's start, so a follow-up run
  // after a reply gets its own budget.
  const since = Date.parse(m.runStarted || m.started);
  if (!since || Date.now() - since < limit * 60_000) return false;
  // A visual-review critic past its limit is stopped and counts as a failed
  // critic run (review.settleCritic retries once, then tells the planner).
  if (m.mode === "critic") {
    const why = `time limit (${limit} min)`;
    const stopped = withSettleLock(m, (fresh) => {
      setMeta(fresh.id, { stopReason: why });
      interruptSession(fresh.session);
      if (fresh.pid) { try { process.kill(-fresh.pid, "SIGTERM"); } catch {} }
      finishStop(fresh, why);
    });
    if (stopped) settleExit(meta(m.id));
    return true;
  }
  // A scout waiting on the architect is not slow; its clock waits too.
  if (m.mode === "scout" && openQuestion(m)) return false;
  if (m.mode === "scout") { timeLimitScout(m, limit); return true; }
  if (!m.budgetReported) {
    setMeta(m.id, { budgetReported: now() });
    const ev = events(m.id);
    const mins = Math.round((Date.now() - since) / 60000);
    inbox(m.id, "stalled", { text: `Over its ${limit}-minute budget (running ${mins} min). It keeps running. Last steps:\n${ev.lines.slice(-4).join("\n") || "(none)"}\n→ keep waiting, note("${m.id}", ...) to narrow it, or stop("${m.id}").` });
    log("FOREMAN", m.id, "budget", `over its ${limit}-minute budget`);
  }
  return false;
}

// True while the task's current run waits on a question: one asked since
// runStarted with no answer file yet. An answer file of any kind closes it,
// including the auto answer the server writes when it gives up waiting.
// Questions from earlier runs do not count.
function openQuestion(m) {
  const dir = taskDir(m.id);
  let files = [];
  try { files = fs.readdirSync(path.join(dir, "questions")).filter((f) => f.endsWith(".json")); } catch { return false; }
  const since = Date.parse(m.runStarted || "") || 0;
  return files.some((f) => {
    if (fs.existsSync(path.join(dir, "answers", f))) return false;
    const q = readJSON(path.join(dir, "questions", f));
    return (Date.parse(q?.t || "") || 0) >= since;
  });
}

// Run `fn(fresh meta)` under the task's settle lock, only while the run that
// `m` (a sweep's snapshot) saw is still running and unsettled. `needExit`
// says whether the exit file must be there (settling an exit) or must not be
// (stopping a live run). Returns true when fn ran. Two sweepers (wait_any, the
// plugin watcher, status) must never both act on one run.
function withSettleLock(m, fn, { needExit = false } = {}) {
  const lock = path.join(taskDir(m.id), "settle.lock");
  if (!takeLock(lock)) return false;
  try {
    const fresh = meta(m.id);
    if (!fresh || fresh.state !== "running" || fresh.exitReported) return false;
    if ((fresh.runStarted || null) !== (m.runStarted || null)) return false;
    if (fs.existsSync(exitFile(m.id)) !== needExit) return false;
    fn(fresh);
    return true;
  } finally { fs.rmSync(lock, { force: true }); }
}

function timeLimitScout(m, limit) {
  withSettleLock(m, (fresh) => timeLimitScoutLocked(fresh, limit));
}

function timeLimitScoutLocked(m, limit) {
  const why = `time limit (${limit} min)`;
  setMeta(m.id, { stopReason: why });
  interruptSession(m.session);
  if (m.pid) { try { process.kill(-m.pid, "SIGTERM"); } catch {} }
  finishStop(m, why);
  const last = events(m.id).lastText.trim();
  const summary = `TIME LIMIT (${limit} min): partial findings — ${last || "(the scout wrote no text before the limit)"}`;
  const risks = `Stopped by foreman after ${limit} minutes; the findings may be incomplete. reply() continues it with a fresh limit.`;
  writeJSON(path.join(taskDir(m.id), "done.json"), { summary, risks, artifacts: [], t: now(), timeLimit: true });
  // Finish it here, so the next sweep does not treat the exit as a crash or
  // restart it for queued notes.
  setMeta(m.id, { state: "done", exitReported: true, exitCode: why, progress: `stopped at ${limit}-min limit` });
  inbox(m.id, "done", { summary, risks, artifacts: [], defaults: m.defaults || [] });
  log(m.id, "OPUS", "done", summary.slice(0, 2000));
  releaseClaims(m.id);
  advancePlan(m.project, m.plan_step, "merged");
}

// ── notes and queued replies ──
const notesFile = (id) => path.join(taskDir(id), "notes.json");
export const readNotes = (id) => readJSON(notesFile(id), []);
export function addNote(id, text, kind) { const n = readNotes(id); n.push({ text, kind, t: now(), delivered: false }); writeJSON(notesFile(id), n); }
// Undelivered notes as one text, marking them delivered.
export function takeNotes(id, kinds = ["note", "reply"]) {
  const n = readNotes(id); const pending = n.filter((x) => !x.delivered && kinds.includes(x.kind));
  if (!pending.length) return "";
  for (const x of pending) x.delivered = true;
  writeJSON(notesFile(id), n);
  return pending.map((x) => `ARCHITECT ${x.kind === "reply" ? "FOLLOW-UP" : "NOTE"}: ${x.text}`).join("\n\n");
}
// Undelivered notes without marking them delivered, so result() can warn
// that a note is queued but has not reached the builder yet.
export function peekNotes(id, kinds = ["note", "reply"]) {
  return readNotes(id).filter((x) => !x.delivered && kinds.includes(x.kind));
}

// Parse OpenCode's JSON event stream: short lines for Opus, structured steps
// for the dashboard, and token/cost totals.
export function events(id) {
  const f = path.join(taskDir(id), "events.jsonl");
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const out = { lines: [], steps: [], cost: 0, lastText: "", tokens, lastAt: null };
  if (!fs.existsSync(f)) return out;
  for (const raw of fs.readFileSync(f, "utf8").split("\n")) {
    if (!raw.startsWith("{")) continue;
    let e; try { e = JSON.parse(raw); } catch { continue; }
    const p = e.part || {}; const t = e.timestamp ? new Date(e.timestamp).toISOString() : null;
    if (t) out.lastAt = t;
    if (e.type === "step_finish") {
      out.cost += p.cost || 0; const k = p.tokens || {};
      tokens.input += k.input || 0; tokens.output += k.output || 0; tokens.reasoning += k.reasoning || 0;
      tokens.cacheRead += k.cache?.read || 0; tokens.cacheWrite += k.cache?.write || 0;
    }
    if (e.type === "text" && p.text) {
      out.lastText = p.text; out.lines.push(`text: ${p.text.slice(0, 200)}`);
      out.steps.push({ t, kind: "text", text: p.text.slice(0, 2000) });
    }
    if (e.type === "tool_use") {
      const input = JSON.stringify(p.state?.input || {});
      out.lines.push(`tool ${p.tool} ${p.state?.status || ""} ${input.slice(0, 120)}`);
      out.steps.push({ t, kind: "tool", tool: p.tool, status: p.state?.status || "", text: input.slice(0, 600),
        output: String(p.state?.output ?? "").slice(0, 1500) });
    }
    if (e.type === "error") {
      out.lines.push(`ERROR: ${e.error?.message?.slice(0, 300)}`);
      out.steps.push({ t, kind: "error", text: String(e.error?.message || "").slice(0, 1000) });
    }
  }
  return out;
}

// ── plan (one per project) ──
export const PLANS = path.join(HOME, "plans");
fs.mkdirSync(PLANS, { recursive: true });
export const planFile = (project) => path.join(PLANS, projectKey(project) + ".json");
export const readPlan = (project) => readJSON(planFile(project));
export const writePlan = (project, plan) => writeJSON(planFile(project), { ...plan, project, updated: now() });

// ── task creation, queue and start ──
const BUILD_STATES_ACTIVE = ["running", "starting"];
// FOREMAN_PARALLEL_SCOPE=project counts only the task's own project against
// MAX_PARALLEL (the benchmark uses it so other projects cannot take its slots).
export const runningBuilds = (project = null) => allTasks().filter((t) =>
  BUILD_STATES_ACTIVE.includes(t.state) && t.mode === "build" && (!project || t.project === project)).length;

// `effort` (low|high|max) picks the builder's reasoning variant; null means
// BUILDER_VARIANT. `max_minutes` is the time budget: scouts get 10 by default
// and are stopped at it, build tasks have none unless given (never killed).
// `command_max_s` is this task's own shell-command limit in seconds (integer
// 30..900), stored as `commandMaxS`; null means the SHELL_MAX_S default.
// Task kinds. ui build tasks get the visual review loop (src/review.js) by
// default and any build task can ask for it with visual_review: true; render
// tasks attach screenshots only. ui and render get a default skill; every kind
// gets its checklist (unknown ones, such as interface, get "other"). interface
// is a quick task that writes the shared types and signatures others build
// against; its effort defaults to low.
export const TASK_KINDS = ["interface", "ui", "render", "logic", "wiring", "other"];
export const KIND_EFFORT = { interface: "low" };
export const KIND_SKILLS = { ui: "ui-guidance", render: "canvas-rendering" };
export const DEFAULT_REVIEW_STATES = ["main screen"];

// The kind fields of a new task, with defaults filled in.
export function kindFields({ kind = "other", skills = [], review_states = [], visual_review, mode = "build" } = {}) {
  const k = kind || "other";
  if (!TASK_KINDS.includes(k)) throw new Error(`kind must be one of ${TASK_KINDS.join(", ")}`);
  const list = [...new Set((skills || []).map((s) => String(s).trim()).filter(Boolean))];
  if (KIND_SKILLS[k] && !list.includes(KIND_SKILLS[k])) list.push(KIND_SKILLS[k]);
  const visual = mode === "build" && (visual_review === true || (visual_review !== false && RV.VISUAL_KINDS.includes(k)));
  const shots = visual || (mode === "build" && RV.SHOT_KINDS.includes(k));
  const states = (review_states || []).map((s) => String(s).trim()).filter(Boolean);
  return { kind: k, skills: list, visual_review: visual,
    review_states: shots ? (states.length ? [...new Set(states)] : [...DEFAULT_REVIEW_STATES]) : states };
}

// The Claude Code session of the planner that runs this process: its events go
// to that session only (wait_any, the plugin's watcher). Claude Code passes it to
// every MCP server it starts. Null outside Claude Code.
export const plannerSession = () => process.env.CLAUDE_CODE_SESSION_ID || null;
// May `session` take this task's events? A task that records its planner session
// belongs to that session alone; an older task without one is decided by the
// caller's per-project rule (null here). `session` may be a list: every id one
// Claude Code process had (the plugin's watcher after /clear).
export function eventSessionMatch(m, session) {
  if (!m?.plannerSession) return null;
  return (Array.isArray(session) ? session : [session]).includes(m.plannerSession);
}

// New task ids: time plus 4 random bytes. `next` is replaceable so a test can
// force a collision.
export const taskIds = { next: () => `t${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}` };

// Make a new task's folder. A plain (non-recursive) mkdir fails on a folder
// that exists, so two tasks made in one batch can never share an id: on a
// clash a new id is drawn.
function newTaskDir() {
  fs.mkdirSync(TASKS, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const id = taskIds.next();
    const dir = taskDir(id);
    try { fs.mkdirSync(dir); return { id, dir }; }
    catch (e) { if (e.code !== "EEXIST" || attempt >= 5) throw e; }
  }
}

export function createTask({ title, spec, files = [], test_cmd, mode = "build", project, depends_on = [], plan_step, effort = null, max_minutes = null,
  kind = "other", skills = [], review_states = [], visual_review, model = null, command_max_s = null, commandMaxS = null }) {
  if (effort && !BUILDER_EFFORTS.includes(effort)) throw new Error(`effort must be one of ${BUILDER_EFFORTS.join(", ")}`);
  const commandLimit = checkedCommandMaxS(command_max_s ?? commandMaxS);
  const kinds = kindFields({ kind, skills, review_states, visual_review, mode });
  const { id, dir } = newTaskDir();
  fs.writeFileSync(path.join(dir, "spec.md"), spec);
  const budget = Number(max_minutes) > 0 ? Number(max_minutes) : mode === "scout" ? SCOUT_MAX_MINUTES : null;
  writeJSON(path.join(dir, "meta.json"), { id, title, mode, files, test_cmd, project, depends_on, plan_step: plan_step || null,
    effort: effort || KIND_EFFORT[kinds.kind] || null, max_minutes: budget, commandMaxS: commandLimit, ...kinds, review: null,
    session: "ses_foreman" + crypto.randomBytes(6).toString("hex"), agent: mode === "scout" ? "scout" : "builder",
    created: now(), state: "queued", cwd: project, branch: null, base: null, ...(model ? { pinnedModel: model } : {}),
    plannerSession: plannerSession() });
  log("OPUS", id, "spec", `${title}\n${spec}`, { mode, files, depends_on, kind: kinds.kind });
  return id;
}

// ── wiring guard ──
// A task that assembles the app (kind wiring or ui, or any visual_review task)
// must not wait for component builds (logic, render, ui) to be merged: it
// should be built in parallel against the shared interfaces. The first real
// run lost its whole time cap because the wiring task waited for a renderer.
export const ASSEMBLER_KINDS = ["wiring", "ui"];
export const COMPONENT_KINDS = ["logic", "render", "ui"];
const isAssembler = (t) => (t.mode || "build") === "build" && (ASSEMBLER_KINDS.includes(t.kind || "other") || t.visual_review === true);
const isComponent = (d) => (d.mode || "build") === "build" && COMPONENT_KINDS.includes(d.kind || "other");

// The refusal for task `t` (fields as given to delegate: title, kind, mode,
// visual_review, needs_merged) whose dependencies are `deps` (objects with
// title, kind, mode: existing task metas or other tasks of the same batch), or
// "" when it may be created.
export function wiringGuard(t, deps = []) {
  if (t.needs_merged === true || !isAssembler(t)) return "";
  const waits = deps.filter((d) => d && isComponent(d));
  if (!waits.length) return "";
  const titles = waits.map((d) => `"${d.title}"`);
  const list = titles.length > 1 ? `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}` : titles[0];
  return `"${t.title}" waits for ${list} to be merged, so it cannot start until they finish. Build it in parallel against the shared interfaces instead: depend only on the interface task (kind "interface"), and let it import the modules by their agreed signatures. If it truly needs their merged code, set needs_merged: true.`;
}

// A dependency that can never become ready: discarded, failed, a build task
// stopped before it had a branch, or a queued task that itself waits on such a
// dependency (any depth: C after B after a failed A is dead too). Returns
// { id, state } or null; for a dependency dead through its own dependencies,
// state says which ("blocked by tA (failed)").
export function deadDependency(m, seen = new Set()) {
  if (m?.id) seen.add(m.id);
  for (const d of m.depends_on || []) {
    const dm = meta(d);
    if (!dm) continue;
    if (["discarded", "failed"].includes(dm.state) || (dm.mode === "build" && dm.state === "stopped" && !dm.branch)) return { id: d, state: dm.state };
    if (dm.state === "queued" && !seen.has(d)) {
      const inner = deadDependency(dm, seen);
      if (inner) return { id: d, state: `blocked by ${inner.id} (${inner.state})` };
    }
  }
  return null;
}
export const DEAD_DEP_PREFIX = "blocked: dependency ";

// Why a queued task cannot start yet, or null if it can. A reason that
// starts with DEAD_DEP_PREFIX means it never will.
export function blockedBy(m) {
  const dead = deadDependency(m);
  if (dead) return `${DEAD_DEP_PREFIX}${dead.id} is ${dead.state}`;
  for (const d of m.depends_on || []) {
    const dm = meta(d);
    if (!dm) return `unknown dependency ${d}`;
    if (dm.mode === "build" ? dm.state !== "merged" : !["done", "merged"].includes(dm.state)) return `waiting for ${d} (${dm.title}) to be ${dm.mode === "build" ? "merged" : "done"}`;
  }
  const scope = process.env.FOREMAN_PARALLEL_SCOPE === "project" ? m.project : null;
  if (m.mode === "build" && runningBuilds(scope) >= MAX_PARALLEL) return `all ${MAX_PARALLEL} builder slots busy`;
  if (m.mode === "build" && m.files?.length) {
    const c = claimCheck(m.project, m.id, m.files);
    if (c.length) return `files busy: ${c.join(", ")}`;
  }
  return null;
}

// Start a queued task's builder. Safe to run twice: two planner processes can
// both run scheduleQueue on the same queued task, and a retry can follow a
// start that got halfway. A live builder is never started a second time, and
// a branch or worktree an earlier attempt made for this task is reused (a
// second `worktree add -b` failed with "branch already exists" and marked a
// task stopped while its builder ran). Returns "started", "running" (a builder
// for it is already alive) or "busy" (another process is starting it now).
export function startTask(id) {
  if (builderAlive(meta(id))) return markRunning(id);
  const lock = path.join(taskDir(id), "start.lock");
  if (!takeLock(lock)) return "busy";
  try {
    const m = meta(id);
    if (builderAlive(m)) return markRunning(id);
    launch(m);
    return "started";
  } finally { fs.rmSync(lock, { force: true }); }
}

// A builder process for this task exists and has not written its exit file.
const builderAlive = (m) => Boolean(m && pidAlive(m.pid) && !fs.existsSync(exitFile(m.id)));
function markRunning(id) {
  if (meta(id).state !== "running") setMeta(id, { state: "running", waiting: null });
  return "running";
}

// An exclusive lock file holding its owner's pid. A lock is stale when that
// pid is dead, or after a minute when no pid can be read (a holder that has
// not written it yet, or an old lock). After 10 minutes it is stale anyway,
// in case the pid was reused by another process. Returns false when the lock
// is held or cannot be made (a missing folder, no permission).
export function takeLock(file) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd;
    try { fd = fs.openSync(file, "wx"); }
    catch (e) {
      if (e.code !== "EEXIST") return false;
      if (!lockIsStale(file)) return false;
      fs.rmSync(file, { force: true });
      continue;
    }
    try { fs.writeSync(fd, String(process.pid)); } catch {} finally { fs.closeSync(fd); }
    return true;
  }
  return false;
}

function lockIsStale(file) {
  let age, text;
  try { age = Date.now() - fs.statSync(file).mtimeMs; text = fs.readFileSync(file, "utf8").trim(); }
  catch (e) { return e.code === "ENOENT"; } // gone already: try again
  if (age >= 600_000) return true;
  const pid = Number(text);
  if (Number.isInteger(pid) && pid > 0) return !pidAlive(pid);
  return age >= 60_000;
}

const branchExists = (cwd, branch) => { try { git(cwd, "rev-parse", "--verify", "-q", `refs/heads/${branch}`); return true; } catch { return false; } };

// Make the task's worktree at `cwd` on `branch`, branched from the project
// checkout's HEAD, or reuse what an earlier attempt left. Returns the base.
function prepareWorktree(proj, branch, cwd, base) {
  if (branchExists(proj, branch)) {
    const reuse = fs.existsSync(path.join(cwd, ".git")) && currentBranch(cwd) === branch;
    if (!reuse) { git(proj, "worktree", "prune"); git(proj, "worktree", "add", "-q", cwd, branch); }
    return base || git(proj, "merge-base", "HEAD", branch);
  }
  const head = git(proj, "rev-parse", "HEAD");
  git(proj, "worktree", "add", "-q", "-b", branch, cwd, head);
  return head;
}

function launch(m) {
  const id = m.id; const proj = m.project;
  let cwd = proj, branch = null, base, target = null, linkedNodeModules = false;
  if (m.mode === "build") {
    // info/exclude is shared by every checkout of the repo, so this also keeps
    // .foreman/ out of git when the project is a linked worktree.
    addExclude(proj, ".foreman/");
    branch = `foreman/${id}`; cwd = path.join(proj, ".foreman", "wt", id);
    base = prepareWorktree(proj, branch, cwd, m.base);
    linkedNodeModules = linkNodeModules(proj, cwd) || Boolean(m.linkedNodeModules);
    target = m.target || currentBranch(proj);
    if (m.files?.length) claim(id, m.files);
  } else base = git(proj, "rev-parse", "HEAD");
  setMeta(id, { cwd, branch, base, target, linkedNodeModules, started: now() });
  advancePlan(m.project, m.plan_step, "start");
  // Messages queued while the task waited (a reply to a task that failed to
  // start requeues it with the reply as a note) go in the first prompt. They
  // are marked delivered only once the builder started.
  const waiting = readNotes(id).filter((x) => !x.delivered && ["note", "reply"].includes(x.kind));
  const msg = [
    `FOREMAN TASK ${id}: ${m.title}`,
    `Your task_id is "${id}". Pass it to every foreman tool call.`,
    m.mode === "build" ? `Files you own: ${m.files.join(", ") || "(none listed; ask before big changes)"}` : "This is a READ-ONLY scout task. Do not edit anything.",
    m.mode === "build" ? `Your worktree is ${cwd}. Write files only inside it, with repo-relative paths. The project checkout at ${proj} is read-only for you, even where the spec names absolute paths in it: only your worktree's commits are merged.` : "",
    m.test_cmd ? `Acceptance test command: ${m.test_cmd}` : "",
    ...(commandLimitLine(m) ? [commandLimitLine(m)] : []),
    rulesBlock(m.project),
    ...kindBlocks(m),
    "", "SPEC:", fs.readFileSync(path.join(taskDir(id), "spec.md"), "utf8"), "",
    "When finished, call the foreman `done` tool. Ask the architect (ask_architect) about anything the rules say you must not decide alone.",
    ...(waiting.length ? ["", "MESSAGES FROM THE ARCHITECT (sent after the spec; they come first where they differ from it):",
      ...waiting.map((x) => `ARCHITECT ${x.kind === "reply" ? "FOLLOW-UP" : "NOTE"}: ${x.text}`)] : []),
  ].join("\n");
  if (RV.needsShots(m)) { try { fs.mkdirSync(path.join(cwd, RV.SHOTS_DIR), { recursive: true }); } catch {} }
  log("OPUS", id, "start", `${m.title} started${m.depends_on?.length ? ` (after ${m.depends_on.join(", ")})` : ""}`);
  runBuilder(id, msg);
  if (waiting.length) markDelivered(id, waiting);
}

// Mark these notes (readNotes entries) delivered.
function markDelivered(id, list) {
  const keys = new Set(list.map((x) => `${x.t}\u0000${x.kind}\u0000${x.text}`));
  const n = readNotes(id);
  for (const x of n) if (keys.has(`${x.t}\u0000${x.kind}\u0000${x.text}`)) x.delivered = true;
  writeJSON(notesFile(id), n);
}

// The parts of a first message that depend on the task's kind, after the
// project rules: the skills to load, the kind's checklist (build tasks), and
// for visual-review tasks the screenshots the reviewer needs.
export function kindBlocks(m) {
  const out = [];
  if (m.skills?.length) out.push(`Load these skills first with your skill tool: ${m.skills.join(", ")}`);
  if (m.mode !== "build") return out;
  const list = checklistBlock(m.project, m.kind || "other");
  if (list) out.push("", list.trimEnd());
  if (RV.needsShots(m)) {
    const states = m.review_states || [];
    out.push("", "## Screenshots required",
      RV.isVisual(m)
        ? `This is a visual task (kind ${m.kind}). A reviewer looks at your screenshots before the architect sees your work; without them your done is sent back.`
        : `This is a visual task (kind ${m.kind}). The architect looks at your screenshots when it reviews your work; no automatic reviewer runs.`,
      "Take one PNG screenshot of each of these states, saved in your worktree under the given name:",
      ...states.map((s) => `- ${s} → ${RV.SHOTS_DIR}/${RV.slugify(s)}.png`),
      `${RV.SHOTS_DIR}/ is git-excluded, so these files are never committed (this replaces the /tmp rule for screenshots). File names must match the state slugs above.`,
      "Playwright is available in web projects. A short script is enough, for example /tmp/foreman-shots.mjs:",
      "  import { chromium } from \"playwright\";",
      "  const browser = await chromium.launch(); const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });",
      "  await page.goto(\"http://localhost:<your port>/\"); // or \"file://\" + the absolute path of index.html",
      `  // drive the app into each state (page.click, page.keyboard.press, page.evaluate), then:`,
      `  await page.screenshot({ path: "${RV.SHOTS_DIR}/${RV.slugify(states[0] || "main screen")}.png" });`,
      "  await browser.close();",
      "Run it with `timeout 120 node /tmp/foreman-shots.mjs` from your worktree, and stop any server you started.",
      "Open each screenshot with your read tool and check it against the spec yourself.",
      "Pass the screenshots as `artifacts` to done, one per state.");
  }
  return out;
}

// Mark a queued task blocked by a dead dependency and tell the planner, once.
// scheduleQueue runs in many processes at the same time (wait_any, the
// plugin's watcher, status, the dashboard): the check and the write happen
// under the task's queue lock on a fresh meta, so only one of them sends the
// event. A process that finds the lock taken leaves it to the holder.
function tellDeadDependency(id, why) {
  const lock = path.join(taskDir(id), "queue.lock");
  if (!takeLock(lock)) return;
  try {
    const m = meta(id);
    if (!m || m.state !== "queued" || (m.depBlocked && m.waiting === why)) return;
    setMeta(id, { waiting: why, depBlocked: true });
    const d = deadDependency(m);
    inbox(id, "stopped", { text: `Cannot start: dependency ${d?.id} is ${d?.state}. Discard this task or re-delegate.` });
    log("FOREMAN", id, "blocked", why);
  } finally { fs.rmSync(lock, { force: true }); }
}

// Start every queued task that can start. Returns ids started.
export function scheduleQueue() {
  const started = [];
  const queued = allTasks().filter((t) => t.state === "queued")
    .sort((a, b) => String(a.created || "").localeCompare(String(b.created || "")));
  for (const m of queued) {
    const why = blockedBy(m);
    if (why) {
      const dead = why.startsWith(DEAD_DEP_PREFIX);
      // Tell the planner once when a dependency can never be ready.
      if (dead && !(m.depBlocked && m.waiting === why)) { tellDeadDependency(m.id, why); continue; }
      if (m.waiting !== why || Boolean(m.depBlocked) !== dead) setMeta(m.id, { waiting: why, depBlocked: dead });
      continue;
    }
    if (m.depBlocked) setMeta(m.id, { depBlocked: false });
    try { if (startTask(m.id) === "started") started.push(m.id); }
    catch (e) {
      // Never call a task failed while its builder runs, or after another
      // process has moved it on.
      const cur = meta(m.id);
      if (builderAlive(cur)) { markRunning(m.id); log("FOREMAN", m.id, "start", `start error ignored, its builder is running: ${String(e.message).slice(0, 200)}`); continue; }
      if (cur?.state !== "queued") { log("FOREMAN", m.id, "start", `start error ignored, the task is now ${cur?.state}: ${String(e.message).slice(0, 200)}`); continue; }
      setMeta(m.id, { state: "failed", waiting: String(e.message).slice(0, 300) });
      inbox(m.id, "stopped", { text: `Could not start: ${String(e.message).slice(0, 300)}` });
      if (m.mode === "scout") advancePlan(m.project, m.plan_step, "merged");
    }
  }
  return started;
}

// Turn finished builder processes into inbox events (called by the planner).
export const STALL_MS = Number(process.env.FOREMAN_STALL_MIN || 5) * 60_000;

// A run that died on a network error is worth restarting: nothing was the
// builder's fault and the files it wrote are already on disk. Retry at most
// twice per task; anything else keeps today's behaviour.
const NETWORK_ERROR = /ECONNRESET|ETIMEDOUT|socket connection was closed|fetch failed|network/i;
const MAX_AUTO_RETRIES = 2;
const RETRY_MESSAGE = "Your run was cut off by a network error, not by anything you did. Continue from where you were; check the files you already wrote first.";
function lastErrorMessage(id) {
  const steps = events(id).steps;
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i].kind === "error") return steps[i].text || "";
  return "";
}
// The log line when this exit deserves a retry, or "" when it does not.
function retryReason(m) {
  const used = Number(m.autoRetries) || 0;
  if (used >= MAX_AUTO_RETRIES) return "";
  if (!NETWORK_ERROR.test(lastErrorMessage(m.id))) return "";
  return `network error, restarting in the same session (auto-retry ${used + 1}/${MAX_AUTO_RETRIES})`;
}
function checkStall(m) {
  const ev = events(m.id);
  const last = [ev.lastAt, m.progressAt, m.runStarted].filter(Boolean).map(Date.parse).reduce((a, b) => Math.max(a, b), 0);
  if (!last || openQuestion(m)) return;
  if (Date.now() - last < STALL_MS) return;
  if (m.stallReported && Date.parse(m.stallReported) >= last) return; // already told Opus about this silence
  setMeta(m.id, { stallReported: new Date(last).toISOString() });
  const mins = Math.round((Date.now() - last) / 60000);
  inbox(m.id, "stalled", { text: `No new step for ${mins} min. Last steps:\n${ev.lines.slice(-4).join("\n") || "(none)"}\n→ stop("${m.id}") then reply() to continue, note() to nudge, or keep waiting.` });
  log(m.id, "OPUS", "stalled", `no new step for ${mins} min`);
}

export function sweepExits() {
  const tasks = allTasks();
  try { killLongCommands(tasks); } catch (e) { log("FOREMAN", "-", "error", `long-command check failed: ${e.message}`); }
  for (const m of [...tasks, ...RV.allCritics()]) {
    if (m.state !== "running" || m.exitReported) continue;
    const ef = path.join(taskDir(m.id), "exit");
    if (!fs.existsSync(ef)) {
      // The process died without writing its exit (a reboot, kill -9 of the
      // group): settle it now instead of leaving it "running" for ever.
      if (builderGone(m)) { settleGone(m); continue; }
      // A critic has its time limit instead of stall events.
      if (!overBudget(m) && m.mode !== "critic") checkStall(m);
      continue;
    }
    settleExit(m);
  }
  RV.recoverReviews();
  scheduleQueue();
}

// A run younger than this may not have its pid in meta yet; never judge it.
export const GONE_GRACE_MS = 10_000;
// True when a running task's builder process is gone. A run whose start time
// is unknown is not judged.
function builderGone(m) {
  if (pidAlive(m.pid)) return false;
  const since = Date.parse(m.runStarted || m.started || "");
  return Boolean(since) && Date.now() - since > GONE_GRACE_MS;
}

// Write the exit a dead builder never wrote, under the settle lock and only
// for the run the sweep saw, then settle it like any exit.
function settleGone(m) {
  const wrote = withSettleLock(m, (fresh) => {
    if (fresh.pid !== m.pid || !builderGone(fresh)) return;
    fs.writeFileSync(exitFile(m.id), "builder process gone");
    log("FOREMAN", m.id, "gone", `builder process ${fresh.pid ?? "(no pid)"} is gone and wrote no exit`);
  });
  if (wrote && fs.existsSync(exitFile(m.id))) settleExit(meta(m.id));
}

// One running task whose builder has exited: deliver queued notes, retry a
// network failure, or record done/stopped. Any stopReason means someone
// stopped it on purpose (stop, discard, a time limit, the end of a bench run),
// so it is never restarted. stopTask calls this too, so a stop is settled at
// once and does not wait for the next sweep: a planner's MCP server may be
// gone by then (seen when a bench run ended).
// Runs under the task's settle lock on a fresh meta: another sweeper with the
// same exit in its snapshot finds it settled (or restarted) and does nothing.
export function settleExit(m) {
  if (m.mode === "critic") return RV.settleCritic(m);
  withSettleLock(m, settleLocked, { needExit: true });
}

function settleLocked(m) {
  const ef = path.join(taskDir(m.id), "exit");
  const code = fs.existsSync(ef) ? fs.readFileSync(ef, "utf8").trim() : "";
  // A failed commit must not stop the settle: the work stays uncommitted
  // in the worktree, and merge refuses a dirty one.
  try { commitWorktree(m.id); } catch (e) { log("FOREMAN", m.id, "error", `settle: ${String(e.message).slice(0, 300)}`); }
  // Follow-ups or notes that arrived while it ran: continue the same session.
  const pending = m.stopReason ? null : takeNotes(m.id);
  if (pending) {
    log("OPUS", m.id, "reply", "delivering queued follow-up");
    const doneFile = path.join(taskDir(m.id), "done.json");
    const savedDone = fs.existsSync(doneFile) ? fs.readFileSync(doneFile) : null;
    try {
      fs.rmSync(doneFile, { force: true });
      runBuilder(m.id, `FOREMAN TASK ${m.id}\n${pending}\n\nCall \`done\` again when finished.`);
      // A new instruction starts a new run: its network retries count from zero.
      setMeta(m.id, { autoRetries: 0 });
      return;
    } catch (e) {
      // Not restarted: the run's own done still counts.
      if (savedDone && !fs.existsSync(doneFile)) fs.writeFileSync(doneFile, savedDone);
      log("FOREMAN", m.id, "error", `could not deliver the queued follow-up: ${String(e.message).slice(0, 300)}`);
      inbox(m.id, "stopped", { text: `Could not deliver the queued follow-up (${String(e.message).slice(0, 300)}). It said:\n${clip(pending, 1500)}` });
    }
  }
  const done = readJSON(path.join(taskDir(m.id), "done.json"));
  // A visual task's done goes through the review loop first; it surfaces
  // the planner's DONE event itself.
  if (done && !m.stopReason && RV.reviewPending(m)) { RV.onBuilderDone(m.id); return; }
  if (!done && !m.stopReason) {
    const why = retryReason(m);
    if (why) {
      setMeta(m.id, { autoRetries: (Number(m.autoRetries) || 0) + 1 });
      log("FOREMAN", m.id, "retry", why);
      try { runBuilder(m.id, RETRY_MESSAGE); return; }
      catch (e) { log("FOREMAN", m.id, "retry", `could not restart: ${String(e.message).slice(0, 300)}`); }
    }
  }
  const state = done ? "done" : "stopped";
  setMeta(m.id, { state, exitReported: true, exitCode: code });
  if (m.mode === "scout") advancePlan(m.project, m.plan_step, "merged");
  if (!done) {
    const ev = events(m.id);
    if (!m.stopReason) inbox(m.id, "stopped", { text: `Builder process ended (exit ${code}) without calling done. Last text: ${ev.lastText.slice(0, 600)}` });
    log(m.id, "OPUS", "stopped", `exit ${code} without done`);
  }
  killTaskOrphans(m);
  releaseClaims(m.id);
}

// Commit whatever the builder left uncommitted. Returns the short sha of the
// commit foreman made, or null when there was nothing to commit (or the
// worktree is gone, as after a merge). Commits made here carry the author
// foreman@local, so result() can say which ones they are. The project's
// commit hooks run first (pre-commit checks such as lint-staged or a secret
// scan), with HOOK_TIMEOUT_MS to finish. When they fail, the work is still
// committed with --no-verify, because a failed hook used to leave it
// uncommitted for merge to delete; the failure is kept in meta.hookFailures
// and shown by result() and merge, so the planner knows those checks did not
// pass. Commit signing is off (it could wait on a passphrase prompt). Any other
// git failure throws with git's message, so the caller sees it.
export const FOREMAN_EMAIL = "foreman@local";
export const HOOK_TIMEOUT_MS = Number(process.env.FOREMAN_HOOK_TIMEOUT_MS) > 0 ? Number(process.env.FOREMAN_HOOK_TIMEOUT_MS) : 60_000;
export function commitWorktree(id) {
  const m = meta(id);
  if (!m?.branch || !m.cwd || !fs.existsSync(m.cwd)) return null;
  const step = (...args) => {
    try { return git(m.cwd, ...args); }
    catch (e) {
      const why = String(e.stderr || e.message || e).trim().slice(0, 1000);
      log("FOREMAN", id, "error", `commit failed in ${m.cwd}: git ${args.join(" ").slice(0, 120)}: ${why}`);
      throw new Error(`could not commit the work of ${id} in ${m.cwd}: ${why}`);
    }
  };
  const stage = () => {
    step("add", "-A");
    // The node_modules link is excluded, but a project rule like !node_modules
    // could still stage it; it must never reach a commit.
    if (m.linkedNodeModules && isSymlink(path.join(m.cwd, "node_modules"))) step("rm", "-q", "--cached", "--ignore-unmatch", "node_modules");
    return Boolean(step("diff", "--cached", "--name-only"));
  };
  if (!step("status", "--porcelain")) return null;
  if (!stage()) return null;
  const who = ["-c", "user.name=foreman", "-c", `user.email=${FOREMAN_EMAIL}`, "-c", "commit.gpgsign=false"];
  const msg = `foreman ${id}: ${m.title}`;
  let hookError = "";
  try {
    execFileSync("git", [...who, "commit", "-q", "-m", msg], { cwd: m.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: HOOK_TIMEOUT_MS, maxBuffer: 64 << 20 });
  } catch (e) {
    hookError = (e.code === "ETIMEDOUT" || e.signal === "SIGTERM" ? `the commit hooks ran over ${Math.round(HOOK_TIMEOUT_MS / 1000)} s` : String(e.stderr || e.stdout || e.message || e)).trim().slice(0, 1000);
  }
  if (!hookError) return step("rev-parse", "--short", "HEAD");
  // A hook (or the commit itself) failed. A hook may have changed the index or
  // files on its way out, so stage again, then commit without hooks: a real
  // git failure throws here as before.
  if (!stage()) return null;
  step(...who, "commit", "-q", "--no-verify", "-m", msg);
  const sha = step("rev-parse", "--short", "HEAD");
  const failures = [...(meta(id)?.hookFailures || []), { sha, at: now(), error: hookError }].slice(-10);
  setMeta(id, { hookFailures: failures });
  log("FOREMAN", id, "error", `the project's commit hooks failed on foreman's commit ${sha}; committed with --no-verify: ${hookError.slice(0, 600)}`);
  return sha;
}

// One line about commits foreman made without the project's hooks, or "".
export function hookFailureNote(m) {
  const list = m?.hookFailures || [];
  if (!list.length) return "";
  const last = list[list.length - 1];
  return `The project's commit hooks failed on foreman's commit${list.length > 1 ? "s" : ""} ${list.map((f) => f.sha).join(", ")}, so foreman committed with --no-verify; those checks did not pass on this work. Last hook output: ${String(last.error).replace(/\s+/g, " ").slice(0, 400)}`;
}
const isSymlink = (f) => { try { return fs.lstatSync(f).isSymbolicLink(); } catch { return false; } };

// Short shas of the commits foreman made on the task's branch (in base..branch).
export function foremanCommits(m) {
  if (!m?.branch || !m.base) return [];
  try { return git(m.project, "log", "--format=%h", `--author=${FOREMAN_EMAIL}`, `${m.base}..${m.branch}`).split("\n").filter(Boolean).reverse(); }
  catch { return []; }
}

// File claims: one JSON map per project, path -> task id. A task in visual
// review keeps its files: the builder goes back to them after a REVISE.
const CLAIM_HOLD_STATES = [...BUILD_STATES_ACTIVE, "reviewing"];
const claimFile = (project) => path.join(CLAIMS, projectKey(project) + ".json");
export function claimCheck(project, id, paths) {
  const map = readJSON(claimFile(project), {}); const conflicts = [];
  for (const p of paths) {
    const owner = map[p];
    if (owner && owner !== id && CLAIM_HOLD_STATES.includes(meta(owner)?.state)) conflicts.push(`${p} (${owner})`);
  }
  return conflicts;
}
export function claim(id, paths) {
  const m = meta(id); const f = claimFile(m.project);
  const map = readJSON(f, {}); const conflicts = [];
  for (const p of paths) {
    const owner = map[p];
    if (owner && owner !== id && ["running", "reviewing"].includes(meta(owner)?.state)) conflicts.push(`${p} (owned by ${owner}: ${meta(owner).title})`);
  }
  if (conflicts.length) return conflicts;
  for (const p of paths) map[p] = id;
  writeJSON(f, map); return [];
}
export function releaseClaims(id) {
  const m = meta(id); if (!m) return;
  const f = claimFile(m.project); const map = readJSON(f, {});
  for (const k of Object.keys(map)) if (map[k] === id) delete map[k];
  writeJSON(f, map);
}
// Hand the claims on `paths` in one project to task `to` (move_files).
export function moveClaims(project, paths, to) {
  const f = claimFile(project); const map = readJSON(f, {});
  for (const p of paths) map[p] = to;
  writeJSON(f, map);
  return map;
}

// Move a plan step: "start" sets todo → doing, and done → doing again when a
// new task starts in a finished step (a scout may finish before its step's
// builds are even delegated); "merged" sets doing → done when every task of
// that step is finished: merged or discarded, or a scout (which never merges)
// in done, stopped, failed or discarded. Returns a note or "".
export function advancePlan(project, stepId, why) {
  if (!stepId) return "";
  const plan = readPlan(project);
  if (!Array.isArray(plan?.steps)) return "";
  const st = plan.steps.find((x) => x.id === stepId);
  if (!st) return "";
  if (why === "start" && st.status === "todo") {
    st.status = "doing"; writePlan(project, plan); log("OPUS", "PLAN", "plan_step", `${stepId} → doing (first task started)`, { project });
    return `plan step ${stepId} → doing`;
  }
  if (why === "start" && st.status === "done") {
    st.status = "doing"; writePlan(project, plan); log("OPUS", "PLAN", "plan_step", `${stepId} → doing (new task started in a done step)`, { project });
    return `plan step ${stepId} → doing`;
  }
  if (why === "merged" && ["todo", "doing"].includes(st.status)) {
    const finished = (t) => ["merged", "discarded"].includes(t.state)
      || (t.mode === "scout" && ["done", "stopped", "failed", "discarded"].includes(t.state));
    const left = allTasks().filter((t) => t.project === project && t.plan_step === stepId && !finished(t));
    if (left.length) return "";
    st.status = "done"; writePlan(project, plan); log("OPUS", "PLAN", "plan_step", `${stepId} → done (all its tasks merged)`, { project });
    return `plan step ${stepId} → done (all its tasks merged; set it back with plan_step if more is needed)`;
  }
  return "";
}

// Files the task changed that are not in its own list.
export function unlistedFiles(m) {
  if (!m.branch || !m.base) return [];
  let changed = [];
  try { changed = git(m.project, "diff", "--name-only", `${m.base}..${m.branch}`).split("\n").filter(Boolean); } catch {}
  const own = new Set(m.files || []);
  return changed.filter((f) => !own.has(f));
}
