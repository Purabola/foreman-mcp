// The projects registry: the folders the user added through "Add project".
//
// It lives in <FOREMAN_HOME>/projects.json as [{ root, addedAt }]. The file is
// a convenience only: the store lists these roots even when they have no tasks
// or plan, and DELETE removes the entry without ever touching the folder.
//
// Adding a project needs a git repository with at least one commit, because a
// builder works on a branch cut from HEAD. `init: true` makes that first commit
// for the user (a .gitignore with .foreman/, node_modules/ and .DS_Store).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddProjectRequest, ProjectKey } from "../shared/types.ts";
import * as C from "../../src/core.js";
import { GIT_TIMEOUT_MS, gitSync } from "./git.ts";

const GITIGNORE_LINES = [".foreman/", "node_modules/", ".DS_Store"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/;
const COMMIT_MAX = 64 << 20;
// A write (init, add, commit) is allowed longer than a read, but never an
// unbounded wait: a folder macOS protects can hang git forever.
const WRITE_TIMEOUT_MS = 15_000;

export interface ProjectEntry {
  root: string;
  addedAt: number;
}

export class ProjectsError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ProjectsError";
    this.status = status;
  }
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface ProjectsOptions {
  home?: string;
  now?: () => number;
  /** Where a leading ~ points. Tests replace it. */
  homeDir?: string;
  /** Environment for git. Tests use it to control the user identity. */
  env?: NodeJS.ProcessEnv;
}

export interface Projects {
  readonly file: string;
  entries(): ProjectEntry[];
  add(body: AddProjectRequest): ProjectEntry;
  remove(key: ProjectKey): ProjectEntry | null;
}

function defaultEnv(): NodeJS.ProcessEnv {
  return process.env;
}

// Every git call here is bounded and killed on the deadline (see git.ts).
function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = GIT_TIMEOUT_MS): RunResult {
  const result = gitSync(cwd, args, { env, timeoutMs, maxBuffer: COMMIT_MAX });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function gitMessage(result: RunResult): string {
  const text = (result.stderr || result.stdout).trim();
  return text || `git exited with code ${result.status}`;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function expandHome(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.join(homeDir, value.slice(2));
  return value;
}

function normalizeIgnore(line: string): string {
  return line
    .trim()
    .replace(/^!/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function coversForeman(text: string): boolean {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .some((line) => normalizeIgnore(line) === ".foreman");
}

function hasCommits(root: string, env: NodeJS.ProcessEnv): boolean {
  return runGit(root, ["rev-parse", "--verify", "-q", "HEAD"], env).status === 0;
}

function repoTop(dir: string, env: NodeJS.ProcessEnv): string | null {
  const result = runGit(dir, ["rev-parse", "--show-toplevel"], env);
  const top = result.stdout.trim();
  return result.status === 0 && top ? top : null;
}

function appendLine(file: string, line: string): void {
  const existing = readText(file) ?? "";
  if (existing.split(/\r?\n/).some((item) => normalizeIgnore(item) === normalizeIgnore(line))) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = existing.length === 0 || existing.endsWith("\n") ? existing + line + "\n" : `${existing}\n${line}\n`;
  fs.writeFileSync(file, next);
}

// The first commit only needs .gitignore, so it always works in a folder that
// already holds files. A missing git identity is the one common failure and git
// explains it better than we can.
function firstCommit(root: string, env: NodeJS.ProcessEnv): void {
  const ignore = path.join(root, ".gitignore");
  const existing = readText(ignore);
  if (existing === null) {
    fs.writeFileSync(ignore, GITIGNORE_LINES.join("\n") + "\n");
  } else {
    const lines = existing.split(/\r?\n/);
    const missing = GITIGNORE_LINES.filter(
      (wanted) => !lines.some((line) => normalizeIgnore(line) === normalizeIgnore(wanted)),
    );
    if (missing.length > 0) {
      const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
      fs.writeFileSync(ignore, existing + separator + missing.join("\n") + "\n");
    }
  }

  const added = runGit(root, ["add", ".gitignore"], env, WRITE_TIMEOUT_MS);
  if (added.status !== 0) throw new ProjectsError(400, gitMessage(added));
  const committed = runGit(root, ["commit", "-m", "Initial commit"], env, WRITE_TIMEOUT_MS);
  if (committed.status !== 0) throw new ProjectsError(400, gitMessage(committed));
}

// Existing repos keep their own .gitignore. Foreman's folder goes in the local
// exclude file instead, which is not shared with anyone.
function ensureForemanIgnored(root: string, env: NodeJS.ProcessEnv): void {
  const ignore = readText(path.join(root, ".gitignore")) ?? "";
  if (coversForeman(ignore)) return;
  const dir = runGit(root, ["rev-parse", "--absolute-git-dir"], env);
  const gitDir = dir.stdout.trim();
  if (dir.status !== 0 || !gitDir) return;
  appendLine(path.join(gitDir, "info", "exclude"), ".foreman/");
}

function gitInit(root: string, env: NodeJS.ProcessEnv): void {
  const result = runGit(root, ["init", "-b", "main"], env, WRITE_TIMEOUT_MS);
  if (result.status !== 0) throw new ProjectsError(400, gitMessage(result));
}

function writeEntries(file: string, entries: ProjectEntry[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(entries, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

// Bench runs (the builder bench and the foreman bench) make throwaway projects
// under ~/foreman-bench or ~/.foreman-bench. They share FOREMAN_HOME with the
// real projects, so the store would list dozens of them; the dashboard hides
// every project under those two folders. Only those two: a real project may
// have "foreman-bench" somewhere in its own path. `homeDir` is for tests.
export function isBenchRoot(root: string, homeDir: string = os.homedir()): boolean {
  if (!root) return false;
  const resolved = path.resolve(root);
  for (const dir of [path.join(homeDir, "foreman-bench"), path.join(homeDir, ".foreman-bench")]) {
    if (resolved === dir || resolved.startsWith(dir + path.sep)) return true;
  }
  return false;
}

// The real path of a folder, or the path itself when it cannot be resolved.
function realOr(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

// Read the registry without throwing: a missing or broken file simply means no
// registered projects. The store calls this on every build, so it stays cheap.
export function readProjects(home: string): ProjectEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(home, "projects.json"), "utf8")) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const entries: ProjectEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.root !== "string" || !record.root) continue;
    const addedAt = typeof record.addedAt === "number" && Number.isFinite(record.addedAt) ? record.addedAt : 0;
    entries.push({ root: record.root, addedAt });
  }
  return entries;
}

export function createProjects(options: ProjectsOptions = {}): Projects {
  const home = path.resolve(options.home ?? C.HOME);
  const homeDir = options.homeDir ?? os.homedir();
  const clock = options.now ?? Date.now;
  const env = options.env ?? defaultEnv();
  const file = path.join(home, "projects.json");

  function entries(): ProjectEntry[] {
    return readProjects(home);
  }

  // The registry entry for a folder, matched by real path, so a symlink and
  // its target are the same project.
  function knownEntry(list: ProjectEntry[], root: string): ProjectEntry | undefined {
    const real = realOr(root);
    return list.find((entry) => realOr(entry.root) === real);
  }

  // A bench folder never becomes a project: the dashboard hides those, so an
  // add would succeed and then not show. Checked before any git write.
  function refuseBench(...dirs: string[]): void {
    const homes = [homeDir, realOr(homeDir)];
    if (dirs.some((dir) => homes.some((home) => isBenchRoot(dir, home)))) {
      throw new ProjectsError(400, "Bench folders (~/foreman-bench, ~/.foreman-bench) cannot be added as projects.");
    }
  }

  function register(root: string): ProjectEntry {
    const list = entries();
    const known = knownEntry(list, root);
    if (known) return known;
    const entry: ProjectEntry = { root, addedAt: clock() };
    list.push(entry);
    writeEntries(file, list);
    return entry;
  }

  function addExisting(body: Extract<AddProjectRequest, { mode: "existing" }>): ProjectEntry {
    const raw = typeof body.path === "string" ? body.path.trim() : "";
    if (!raw) throw new ProjectsError(400, "path is required");
    const expanded = expandHome(raw, homeDir);
    if (!path.isAbsolute(expanded)) throw new ProjectsError(400, "path must be absolute");
    const input = path.resolve(expanded);
    if (!isDirectory(input)) throw new ProjectsError(400, `${input} is not a folder.`);
    let canonical: string;
    try {
      canonical = fs.realpathSync(input);
    } catch {
      canonical = input;
    }
    refuseBench(input, canonical);
    const known = knownEntry(entries(), canonical);
    if (known) return known;

    let root = repoTop(canonical, env);
    if (root !== null) {
      refuseBench(root);
      if (!hasCommits(root, env)) {
        if (body.init !== true) {
          throw new ProjectsError(409, `${input} is a git repository with no commits yet. Foreman needs one commit.`);
        }
        firstCommit(root, env);
      }
    } else {
      if (body.init !== true) throw new ProjectsError(409, `${input} is not a git repository yet.`);
      gitInit(canonical, env);
      firstCommit(canonical, env);
      // Register git's own top-level path, the same one a later add of this
      // folder (or a symlink to it) finds through repoTop.
      root = repoTop(canonical, env) ?? canonical;
    }

    ensureForemanIgnored(root, env);
    return register(root);
  }

  function addNew(body: Extract<AddProjectRequest, { mode: "new" }>): ProjectEntry {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!NAME.test(name)) {
      throw new ProjectsError(400, "name must be 1-80 characters: letters, numbers, dots, underscores, spaces or dashes.");
    }
    const requestedParent =
      typeof body.parent === "string" && body.parent.trim() ? expandHome(body.parent.trim(), homeDir) : path.join(homeDir, "Documents", "Projects");
    if (!path.isAbsolute(requestedParent)) throw new ProjectsError(400, "parent must be absolute");
    const parent = path.resolve(requestedParent);
    refuseBench(path.join(parent, name));
    try {
      fs.mkdirSync(parent, { recursive: true });
    } catch (error) {
      throw new ProjectsError(400, error instanceof Error ? error.message : String(error));
    }
    let parentRoot: string;
    try {
      parentRoot = fs.realpathSync(parent);
    } catch {
      parentRoot = parent;
    }

    const root = path.join(parentRoot, name);
    refuseBench(root);
    let created = false;
    if (fs.existsSync(root)) {
      if (!isDirectory(root)) throw new ProjectsError(400, `${root} exists and is not a folder.`);
      let contents: string[];
      try {
        contents = fs.readdirSync(root);
      } catch {
        contents = [];
      }
      if (contents.length > 0) throw new ProjectsError(400, `${root} is not empty.`);
    } else {
      try {
        fs.mkdirSync(root);
        created = true;
      } catch (error) {
        throw new ProjectsError(400, error instanceof Error ? error.message : String(error));
      }
    }

    try {
      gitInit(root, env);
      firstCommit(root, env);
    } catch (error) {
      // Leave nothing half made, so the same name works on the next try. A
      // folder we made goes; an empty folder we adopted loses what we added.
      try {
        if (created) {
          fs.rmSync(root, { recursive: true, force: true });
        } else {
          fs.rmSync(path.join(root, ".git"), { recursive: true, force: true });
          fs.rmSync(path.join(root, ".gitignore"), { force: true });
        }
      } catch {
        /* the git error below says more than a cleanup error */
      }
      throw error;
    }
    ensureForemanIgnored(root, env);
    return register(root);
  }

  return {
    file,

    entries,

    add(body: AddProjectRequest): ProjectEntry {
      if (body.mode === "existing") return addExisting(body);
      if (body.mode === "new") return addNew(body);
      throw new ProjectsError(400, "mode must be \"existing\" or \"new\"");
    },

    remove(key: ProjectKey): ProjectEntry | null {
      const list = entries();
      const kept = list.filter((entry) => C.projectKey(entry.root) !== key);
      if (kept.length === list.length) return null;
      writeEntries(file, kept);
      const removed = list.find((entry) => C.projectKey(entry.root) === key) ?? null;
      return removed;
    },
  };
}
