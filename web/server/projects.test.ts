// The projects registry, against real throwaway git repositories. No service,
// no builder: every operation here is a folder and a few git commands.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as C from "../../src/core.js";
import { createProjects, isBenchRoot, ProjectsError, readProjects } from "./projects.ts";

// A git identity the tests control, so a machine without user.name still
// commits. The failure test below points HOME somewhere empty instead.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Foreman Test";
process.env.GIT_AUTHOR_EMAIL = "test@localhost";
process.env.GIT_COMMITTER_NAME = "Foreman Test";
process.env.GIT_COMMITTER_EMAIL = "test@localhost";

const made: string[] = [];

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function run(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: process.env }).trim();
}

function hasHead(dir: string): boolean {
  try {
    run(dir, "rev-parse", "--verify", "-q", "HEAD");
    return true;
  } catch {
    return false;
  }
}

function initRepo(dir: string, commit = true): void {
  fs.mkdirSync(dir, { recursive: true });
  run(dir, "init", "-q");
  if (commit) {
    fs.writeFileSync(path.join(dir, "app.txt"), "one\n");
    run(dir, "add", "-A");
    run(dir, "commit", "-qm", "base");
  }
}

function read(file: string): string {
  return fs.readFileSync(file, "utf8");
}

function gitError(runThis: () => unknown): ProjectsError {
  try {
    runThis();
  } catch (error) {
    assert.ok(error instanceof ProjectsError, `expected ProjectsError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a ProjectsError");
}

test("an existing repository is registered and .foreman goes in info/exclude", () => {
  const home = tmp("foreman-projects-home-");
  const homeDir = tmp("foreman-projects-user-");
  const repo = path.join(homeDir, "work", "repo");
  initRepo(repo, true);
  const projects = createProjects({ home, homeDir });

  const entry = projects.add({ mode: "existing", path: repo });
  assert.equal(entry.root, repo);
  assert.ok(entry.addedAt > 0);

  const saved = readProjects(home);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].root, repo);

  const exclude = read(path.join(repo, ".git", "info", "exclude"));
  assert.match(exclude, /^\.foreman\/$/m, "the local exclude covers .foreman/");
  assert.equal(fs.existsSync(path.join(repo, ".gitignore")), false, "the user's .gitignore is untouched");

  // Registering the same root again is not an error and does not duplicate it.
  const again = projects.add({ mode: "existing", path: repo });
  assert.equal(again.root, repo);
  assert.equal(readProjects(home).length, 1);
});

test("an existing .gitignore that covers .foreman is left alone", () => {
  const home = tmp("foreman-projects-home-");
  const repo = tmp("foreman-projects-repo-");
  initRepo(repo, false);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".foreman/\nnode_modules/\n");
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "base");

  const projects = createProjects({ home });
  projects.add({ mode: "existing", path: repo });

  const exclude = read(path.join(repo, ".git", "info", "exclude"));
  assert.doesNotMatch(exclude, /^\.foreman\/$/m, "no duplicate line in info/exclude");
});

test("a repository with no commits is a 409 until init makes the first commit", () => {
  const home = tmp("foreman-projects-home-");
  const repo = tmp("foreman-projects-nocommit-");
  initRepo(repo, false);
  fs.writeFileSync(path.join(repo, "draft.txt"), "work in progress\n");
  const projects = createProjects({ home });

  const refused = gitError(() => projects.add({ mode: "existing", path: repo }));
  assert.equal(refused.status, 409);
  assert.match(refused.message, /git repository with no commits yet/);
  assert.equal(hasHead(repo), false);

  const entry = projects.add({ mode: "existing", path: repo, init: true });
  assert.equal(entry.root, repo);
  assert.equal(hasHead(repo), true);
  const ignore = read(path.join(repo, ".gitignore"));
  for (const line of [".foreman/", "node_modules/", ".DS_Store"]) assert.match(ignore, new RegExp(`^${line.replace(/[.]/g, "\\.")}$`, "m"));
});

test("a folder that is not a repository is a 409 until init creates one", () => {
  const home = tmp("foreman-projects-home-");
  const dir = tmp("foreman-projects-plain-");
  fs.writeFileSync(path.join(dir, "notes.txt"), "hello\n");
  const projects = createProjects({ home });

  const refused = gitError(() => projects.add({ mode: "existing", path: dir }));
  assert.equal(refused.status, 409);
  assert.match(refused.message, /is not a git repository yet/);

  const entry = projects.add({ mode: "existing", path: dir, init: true });
  assert.equal(entry.root, dir);
  assert.equal(hasHead(dir), true);
  assert.equal(run(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
});

test("a new project is created, initialised and committed", () => {
  const home = tmp("foreman-projects-home-");
  const parent = tmp("foreman-projects-parent-");
  const projects = createProjects({ home });

  const entry = projects.add({ mode: "new", parent, name: "My App" });
  const root = path.join(parent, "My App");
  assert.equal(entry.root, root);
  assert.ok(fs.statSync(root).isDirectory());
  assert.equal(hasHead(root), true);
  assert.equal(run(root, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.deepEqual(run(root, "show", "--pretty=", "--name-only", "HEAD").split("\n"), [".gitignore"]);
  assert.match(read(path.join(root, ".gitignore")), /^\.foreman\/$/m);
});

test("a new project honours a leading ~ and rejects bad names and full folders", () => {
  const home = tmp("foreman-projects-home-");
  const homeDir = tmp("foreman-projects-user-");
  const projects = createProjects({ home, homeDir });

  const viaHome = path.join(homeDir, "Project One");
  initRepo(viaHome, true);
  const entry = projects.add({ mode: "existing", path: "~/Project One" });
  assert.equal(entry.root, viaHome);

  const badName = gitError(() => projects.add({ mode: "new", parent: homeDir, name: "bad/name" }));
  assert.equal(badName.status, 400);
  assert.match(badName.message, /name/);

  const full = path.join(homeDir, "Full");
  fs.mkdirSync(full, { recursive: true });
  fs.writeFileSync(path.join(full, "taken.txt"), "x\n");
  const notEmpty = gitError(() => projects.add({ mode: "new", parent: homeDir, name: "Full" }));
  assert.equal(notEmpty.status, 400);
  assert.match(notEmpty.message, /not empty/);

  const relative = gitError(() => projects.add({ mode: "existing", path: "relative/path" }));
  assert.equal(relative.status, 400);
  assert.match(relative.message, /absolute/);
});

test("an empty folder can be adopted as a new project", () => {
  const home = tmp("foreman-projects-home-");
  const parent = tmp("foreman-projects-parent-");
  fs.mkdirSync(path.join(parent, "Empty"));
  const projects = createProjects({ home });

  const entry = projects.add({ mode: "new", parent, name: "Empty" });
  assert.equal(entry.root, path.join(parent, "Empty"));
  assert.equal(hasHead(entry.root), true);
});

test("forgetting a project removes the entry and never the folder", () => {
  const home = tmp("foreman-projects-home-");
  const repo = tmp("foreman-projects-repo-");
  initRepo(repo, true);
  const projects = createProjects({ home });
  projects.add({ mode: "existing", path: repo });

  const removed = projects.remove(C.projectKey(repo));
  assert.ok(removed);
  assert.equal(removed.root, repo);
  assert.deepEqual(readProjects(home), []);
  assert.ok(fs.existsSync(repo), "the folder survived");
  assert.equal(projects.remove(C.projectKey(repo)), null, "forgetting twice is a no-op");
});

test("a failed first commit answers 400 with git's own message", () => {
  const home = tmp("foreman-projects-home-");
  const emptyHome = tmp("foreman-projects-nouser-");
  const repo = tmp("foreman-projects-noident-");
  initRepo(repo, false);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: emptyHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // macOS git invents an identity from the user and host when these are
    // absent. Empty strings make the commit fail the way a bare machine does.
    GIT_AUTHOR_NAME: "",
    GIT_AUTHOR_EMAIL: "",
    GIT_COMMITTER_NAME: "",
    GIT_COMMITTER_EMAIL: "",
  };
  const projects = createProjects({ home, env });

  const failed = gitError(() => projects.add({ mode: "existing", path: repo, init: true }));
  assert.equal(failed.status, 400);
  assert.match(failed.message, /empty ident|Please tell me who you are|Author identity unknown/i);
  assert.equal(hasHead(repo), false);
});

test("a broken projects.json reads as empty instead of throwing", () => {
  const home = tmp("foreman-projects-home-");
  fs.writeFileSync(path.join(home, "projects.json"), "{not json");
  assert.deepEqual(readProjects(home), []);
});

test("isBenchRoot matches only the two bench folders in the user's home", () => {
  const homeDir = "/Users/someone";
  assert.equal(isBenchRoot("/Users/someone/foreman-bench/runs/20261209-F-apzx/ws", homeDir), true);
  assert.equal(isBenchRoot("/Users/someone/foreman-bench/builders/runs/x/project", homeDir), true);
  assert.equal(isBenchRoot("/Users/someone/.foreman-bench/runs/x/ws", homeDir), true);
  assert.equal(isBenchRoot("/Users/someone/foreman-bench", homeDir), true);
  // A real project may have a foreman-bench folder somewhere in its path.
  assert.equal(isBenchRoot("/private/tmp/elsewhere/foreman-bench/ws", homeDir), false);
  assert.equal(isBenchRoot("/Users/someone/code/foreman-bench/app", homeDir), false);
  assert.equal(isBenchRoot("/Users/someone/code/app/.foreman-bench/x", homeDir), false);
  assert.equal(isBenchRoot("/Users/someone/code/foreman-mcp", homeDir), false);
  assert.equal(isBenchRoot("/Users/someone/code/foreman-bench-notes", homeDir), false);
  assert.equal(isBenchRoot("/Users/someone/foreman-benchmarks/app", homeDir), false);
  assert.equal(isBenchRoot("", homeDir), false);
});

test("a bench folder is refused with a 400 before any git write; a foreman-bench folder elsewhere is a project", () => {
  const home = tmp("foreman-projects-home-");
  const homeDir = tmp("foreman-projects-user-");
  const projects = createProjects({ home, homeDir });

  const plain = path.join(homeDir, "foreman-bench", "runs", "x", "ws");
  fs.mkdirSync(plain, { recursive: true });
  const refused = gitError(() => projects.add({ mode: "existing", path: plain, init: true }));
  assert.equal(refused.status, 400);
  assert.match(refused.message, /Bench folders/);
  assert.equal(fs.existsSync(path.join(plain, ".git")), false, "no git init");
  assert.equal(fs.existsSync(path.join(plain, ".gitignore")), false, "no first commit");

  const repo = path.join(homeDir, ".foreman-bench", "runs", "y", "ws");
  initRepo(repo, false);
  const noCommit = gitError(() => projects.add({ mode: "existing", path: repo, init: true }));
  assert.equal(noCommit.status, 400);
  assert.equal(hasHead(repo), false, "no first commit in a bench repo");

  const created = gitError(() => projects.add({ mode: "new", parent: path.join(homeDir, "foreman-bench"), name: "App" }));
  assert.equal(created.status, 400);
  assert.equal(fs.existsSync(path.join(homeDir, "foreman-bench", "App")), false, "no folder made");
  assert.deepEqual(readProjects(home), [], "nothing registered");

  // The same folder name away from the home is an ordinary project.
  const elsewhere = path.join(homeDir, "code", "foreman-bench", "app");
  initRepo(elsewhere, true);
  assert.equal(projects.add({ mode: "existing", path: elsewhere }).root, elsewhere);
});

test("init of a plain folder through a symlink registers the real top-level path, once", () => {
  const home = tmp("foreman-projects-home-");
  const real = tmp("foreman-projects-real-");
  const links = tmp("foreman-projects-links-");
  const link = path.join(links, "alias");
  fs.symlinkSync(real, link);
  const projects = createProjects({ home });

  const entry = projects.add({ mode: "existing", path: link, init: true });
  assert.equal(entry.root, real, "the real path, not the symlink");
  assert.equal(hasHead(real), true);

  // The real folder and the alias are the same project.
  assert.equal(projects.add({ mode: "existing", path: real }).root, real);
  assert.equal(projects.add({ mode: "existing", path: link }).root, real);
  assert.equal(readProjects(home).length, 1);
});

test("a new project whose first commit fails leaves no folder behind", () => {
  const home = tmp("foreman-projects-home-");
  const parent = tmp("foreman-projects-parent-");
  const emptyHome = tmp("foreman-projects-nouser-");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: emptyHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "",
    GIT_AUTHOR_EMAIL: "",
    GIT_COMMITTER_NAME: "",
    GIT_COMMITTER_EMAIL: "",
  };
  const broken = createProjects({ home, env });

  const failed = gitError(() => broken.add({ mode: "new", parent, name: "Fresh" }));
  assert.equal(failed.status, 400);
  assert.equal(fs.existsSync(path.join(parent, "Fresh")), false, "the folder it made is gone");

  // An empty folder it adopted stays, and stays empty.
  fs.mkdirSync(path.join(parent, "Adopted"));
  gitError(() => broken.add({ mode: "new", parent, name: "Adopted" }));
  assert.deepEqual(fs.readdirSync(path.join(parent, "Adopted")), []);

  // So the same name works once git can commit.
  const working = createProjects({ home });
  assert.equal(working.add({ mode: "new", parent, name: "Fresh" }).root, path.join(parent, "Fresh"));
  assert.equal(working.add({ mode: "new", parent, name: "Adopted" }).root, path.join(parent, "Adopted"));
  assert.equal(readProjects(home).length, 2);
});
