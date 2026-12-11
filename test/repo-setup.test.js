// repoRoot's repo-setup hints (src/core.js): a folder that is no repo, an
// empty repo, a missing folder and home/top-level folders each get a message
// Claude can follow without asking. No builder runs here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-reposetup-")));
process.env.FOREMAN_HOME = path.join(base, "home");
process.env.FOREMAN_OPENCODE = "/bin/true";

const C = await import("../src/core.js");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const mkdir = (name) => { const d = path.join(base, name); fs.mkdirSync(d, { recursive: true }); return d; };
const thrown = (fn) => { try { fn(); } catch (e) { return e.message; } assert.fail("expected a throw"); };

test("not a repo: the error tells Claude to set the repo up, then retry", () => {
  const dir = mkdir("plain");
  const msg = thrown(() => C.repoRoot(dir));
  assert.ok(msg.startsWith(`${dir} is not a git repository, and foreman needs one`), msg);
  for (const part of ["builders work in git worktrees", "Set it up now, then call this tool again",
    "run `git init` in " + dir, ".gitignore", "dependencies", "build output", "caches", ".env", "secrets", ".foreman/",
    "`git add -A`", '`git commit -m "Initial commit"`', "Check `git status` first", "do not commit secrets or large binaries",
    "Tell the user in one line that you created the repository"]) {
    assert.ok(msg.includes(part), `${part} in: ${msg}`);
  }
  assert.equal(C.repoSetupHint(dir, "not-a-repo"), msg);
  assert.equal(C.repoSetupHint(dir), msg, "the kind is detected when omitted");
});

test("empty repo: the error asks for a first commit with the same steps", () => {
  const dir = mkdir("empty");
  sh(dir, "init", "-q", "-b", "main");
  const msg = thrown(() => C.repoRoot(dir));
  assert.ok(msg.startsWith(`The repository at ${dir} has no commits yet, and foreman needs one`), msg);
  for (const part of [".gitignore", "`git add -A`", '`git commit -m "Initial commit"`', "do not commit secrets", "Tell the user in one line"]) {
    assert.ok(msg.includes(part), `${part} in: ${msg}`);
  }
  assert.equal(C.repoSetupHint(dir, "no-commits"), msg);
  assert.equal(C.repoSetupHint(dir), msg);
});

test("a repo with a commit needs no hint and repoRoot returns its root", () => {
  const dir = mkdir("real");
  sh(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  assert.equal(C.repoRoot(dir), dir);
  assert.equal(C.repoSetupHint(dir), "");
});

test("home and top-level folders: no git init there, pick a project folder", () => {
  const home = os.homedir();
  for (const dir of [home, path.join(home, "Downloads"), path.join(home, "Desktop"), path.join(home, "Documents"), path.join(home, "Downloads") + "/"]) {
    const clean = dir.endsWith("/") ? dir.slice(0, -1) : dir;
    const msg = C.repoSetupHint(dir, "not-a-repo");
    assert.ok(msg.startsWith(`${clean} is not a project folder`), `${dir}: ${msg}`);
    assert.ok(msg.includes("Create or pick a project folder"), msg);
    assert.ok(msg.includes(`${clean}/<name>`), msg);
    assert.ok(msg.includes("pass it as project"), msg);
    assert.ok(!msg.includes("git init"), `no git init advice for ${dir}: ${msg}`);
  }
  // Exactly those paths: a subfolder of Downloads is a normal project folder.
  const sub = path.join(home, "Downloads", "my-project");
  assert.ok(C.repoSetupHint(sub, "not-a-repo").includes("`git init`"), C.repoSetupHint(sub, "not-a-repo"));
});

test("a missing folder is said plainly, with no git advice", () => {
  const dir = path.join(base, "no-such-folder");
  const msg = thrown(() => C.repoRoot(dir));
  assert.ok(msg.startsWith(`${dir} does not exist`), msg);
  assert.ok(!msg.includes("git init"), msg);
  assert.equal(C.repoSetupHint(dir), msg);
  assert.equal(C.repoSetupHint(dir, "missing"), msg);
});
