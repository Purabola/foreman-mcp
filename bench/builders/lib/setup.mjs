// The run's project: a copy of the task's start/ (never reference/ or
// hidden/), a git repo with one "start" commit, and the installed
// dependencies from a per-task cache.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { git, runProc } from "./common.mjs";

const SKIP_COPY = new Set(["node_modules", ".build", ".git", ".DS_Store", ".swiftpm"]);
const LOCK_FILES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "Package.resolved"];
const MANIFESTS = ["package.json", "Package.swift"];
export const INSTALL_TIMEOUT_MS = 15 * 60_000;
const MARKER = ".bench-installed";

export function copyStart(startDir, project) {
  fs.mkdirSync(project, { recursive: true });
  fs.cpSync(startDir, project, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => !SKIP_COPY.has(path.basename(src)),
  });
}

// Files under `dir` (not in node_modules, .build or .git) whose base name is
// in `names`, relative and sorted.
function findFiles(dir, names, depth = 4) {
  const out = [];
  const walk = (rel, d) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) { if (!SKIP_COPY.has(e.name) && d < depth) walk(child, d + 1); }
      else if (names.includes(e.name)) out.push(child);
    }
  };
  walk("", 0);
  return out.sort();
}

// The cache key of a task's install: the install command plus its lock files
// (or, without any, its manifests).
export function depsHash(startDir, install) {
  const files = findFiles(startDir, LOCK_FILES);
  const keyFiles = files.length ? files : findFiles(startDir, MANIFESTS);
  const h = crypto.createHash("sha256").update(`install:${install}\n`);
  for (const f of keyFiles) h.update(`${f}\n`).update(fs.readFileSync(path.join(startDir, f)));
  return { hash: h.digest("hex").slice(0, 16), keyFiles };
}

export const cacheDirFor = (root, task, hash) => path.join(root, "cache", task.name, hash);

// The installed copy of start/ for this task, made once per lock file. Safe
// when parallel runs race: each installs into its own temp folder and the
// first rename wins.
export async function ensureInstall(task, root, { log = () => {} } = {}) {
  if (!task.install) return null;
  const { hash } = depsHash(task.startDir, task.install);
  const dir = cacheDirFor(root, task, hash);
  if (fs.existsSync(path.join(dir, MARKER))) return dir;
  const tmp = `${dir}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  copyStart(task.startDir, tmp);
  log(`install: ${task.install} in ${tmp}`);
  const res = await runProc(task.install, [], { cwd: tmp, shell: true, timeoutMs: INSTALL_TIMEOUT_MS, logFile: `${dir}.install.log` });
  if (res.code !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`install "${task.install}" failed for ${task.name} (exit ${res.code}${res.timedOut ? ", timed out" : ""}): ${res.tail.slice(-800)}`);
  }
  fs.writeFileSync(path.join(tmp, MARKER), `${new Date().toISOString()}\n`);
  try { fs.renameSync(tmp, dir); }
  catch { fs.rmSync(tmp, { recursive: true, force: true }); } // another run got there first
  if (!fs.existsSync(path.join(dir, MARKER))) throw new Error(`install cache ${dir} is incomplete`);
  return dir;
}

// The node_modules folders of an installed copy, relative: the root one and
// those of packages up to four folders down (foreman links the same set into
// its worktrees).
export function depDirs(dir, maxDepth = 4) {
  const out = [];
  const walk = (rel, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === ".git") continue;
      const child = rel ? path.join(rel, e.name) : e.name;
      if (e.name === "node_modules") { out.push(child); continue; }
      if (e.name.startsWith(".") || depth >= maxDepth) continue;
      walk(child, depth + 1);
    }
  };
  walk("", 0);
  return out.sort();
}

// Put the cache's dependency folders into the project. They are cloned, not
// symlinked: foreman's nodeModulesDirs() only follows real folders
// (Dirent.isDirectory() is false for a symlink), so a symlinked node_modules
// in the project would never reach the builder's worktree. On APFS `cp -c`
// makes copy-on-write clones, so this costs neither time nor disk.
export function installDeps(cacheDir, project) {
  if (!cacheDir) return [];
  const placed = [];
  for (const rel of depDirs(cacheDir)) {
    const dst = path.join(project, rel);
    if (!fs.existsSync(path.dirname(dst)) || fs.existsSync(dst)) continue;
    cloneDir(path.join(cacheDir, rel), dst);
    placed.push(rel);
  }
  return placed;
}

function cloneDir(src, dst) {
  const tries = process.platform === "darwin" ? [["-cR"], ["-R"]] : [["-R", "--reflink=auto"], ["-R"]];
  for (const flags of tries) {
    try { execFileSync("cp", [...flags, src, dst], { stdio: ["ignore", "ignore", "pipe"] }); return; }
    catch { fs.rmSync(dst, { recursive: true, force: true }); }
  }
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

export function addExcludes(project, lines) {
  const file = path.join(project, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const missing = lines.filter((l) => !have.split("\n").includes(l));
  if (missing.length) fs.appendFileSync(file, `${have && !have.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}

const commitArgs = ["-c", "user.name=bench", "-c", "user.email=bench@local", "-c", "commit.gpgsign=false"];

// The whole project setup: copy, git init, dependencies (git-excluded), one
// "start" commit. Returns what it did, for result.json.
export function setupProject({ task, project, cacheDir }) {
  copyStart(task.startDir, project);
  git(project, "init", "-q", "-b", "main");
  const deps = installDeps(cacheDir, project);
  // Build output that is never source: without these a start/ with no
  // .gitignore (SwiftPM's .build/) would land in the builder's commits, since
  // info/exclude is shared by every worktree of the repo.
  addExcludes(project, [".foreman/", ...deps.map((d) => `/${d}`), ".build/", ".swiftpm/", ".DS_Store"]);
  git(project, "add", "-A");
  git(project, ...commitArgs, "commit", "-q", "--allow-empty", "--no-verify", "-m", "start");
  return { deps, base: git(project, "rev-parse", "HEAD"), baseline: projectStatus(project, deps) };
}

// git status of the project checkout: every changed, untracked or ignored
// path except .foreman/ (foreman's worktrees) and the dependency folders.
export function projectStatus(project, deps = []) {
  let out = "";
  try { out = git(project, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"); } catch { return []; }
  const skip = (p) => p === ".foreman" || p.startsWith(".foreman/") || deps.some((d) => p === d || p.startsWith(`${d}/`));
  return out.split("\n").filter(Boolean).map((line) => {
    let p = line.slice(3);
    if (p.includes(" -> ")) p = p.split(" -> ").pop();
    if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
    return { status: line.slice(0, 2), path: p.replace(/\/$/, "") };
  }).filter((e) => !skip(e.path));
}

// Files a builder wrote in the project checkout instead of its worktree:
// the status now, minus what was there right after setup.
export function strayFiles(project, deps = [], baseline = []) {
  const before = new Set(baseline.map((e) => `${e.status}${e.path}`));
  return projectStatus(project, deps).filter((e) => !before.has(`${e.status}${e.path}`));
}
