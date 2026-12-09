// Tests for src/checklists.js: definition-of-done checklists by task kind,
// looked up project > user ($FOREMAN_HOME) > repo default.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-checklists-home-"));
process.env.FOREMAN_HOME = home;

const { KINDS, MAX_CHECKLIST_BYTES, checklistBlock, checklistFor, checklistPaths } = await import(
  "../src/checklists.js"
);

const repoDefaults = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "checklists");

function tempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foreman-checklists-proj-"));
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const projectFile = (root, kind) => path.join(root, ".foreman", "checklists", `${kind}.md`);
const userFile = (kind) => path.join(home, "checklists", `${kind}.md`);

test("KINDS is the fixed list", () => {
  assert.deepEqual(KINDS, ["ui", "render", "logic", "wiring", "other"]);
});

test("every kind has a repo default with 8-15 checklist items", () => {
  for (const kind of KINDS) {
    const file = path.join(repoDefaults, `${kind}.md`);
    const items = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- [ ] "));
    assert.ok(items.length >= 8 && items.length <= 15, `${kind}.md has ${items.length} items`);
  }
});

test("checklistPaths gives project, user, default in order", () => {
  const root = tempProject();
  assert.deepEqual(checklistPaths(root, "ui"), [
    projectFile(root, "ui"),
    userFile("ui"),
    path.join(repoDefaults, "ui.md"),
  ]);
});

test("lookup order: project > user > default", () => {
  const root = tempProject();
  const kind = "render";
  const def = checklistFor(root, kind);
  assert.equal(def.source, "default");
  assert.equal(def.kind, kind);
  assert.equal(def.text, fs.readFileSync(path.join(repoDefaults, "render.md"), "utf8").trimEnd());

  write(userFile(kind), "- [ ] user item\n");
  try {
    assert.deepEqual(checklistFor(root, kind), { kind, text: "- [ ] user item", source: "user" });

    write(projectFile(root, kind), "- [ ] project item   \r\n\n\n");
    assert.deepEqual(checklistFor(root, kind), { kind, text: "- [ ] project item", source: "project" });

    // Read fresh on every call: an edit applies at once.
    write(projectFile(root, kind), "- [ ] edited\n");
    assert.equal(checklistFor(root, kind).text, "- [ ] edited");

    // An empty project file falls through to the next level.
    write(projectFile(root, kind), "  \n");
    assert.equal(checklistFor(root, kind).source, "user");
  } finally {
    fs.rmSync(userFile(kind), { force: true });
  }
  assert.equal(checklistFor(root, kind).source, "default");
});

test("FOREMAN_HOME is read at call time", () => {
  const root = tempProject();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-checklists-home2-"));
  write(path.join(other, "checklists", "logic.md"), "- [ ] from other home");
  process.env.FOREMAN_HOME = other;
  try {
    assert.deepEqual(checklistFor(root, "logic"), {
      kind: "logic",
      text: "- [ ] from other home",
      source: "user",
    });
  } finally {
    process.env.FOREMAN_HOME = home;
  }
});

test("unknown or missing kind falls back to other", () => {
  const root = tempProject();
  for (const kind of ["banana", "", undefined, null, 42]) {
    const got = checklistFor(root, kind);
    assert.equal(got.kind, "other");
    assert.equal(got.source, "default");
  }
  assert.equal(checklistFor(root, " UI ").kind, "ui");
  write(projectFile(root, "other"), "- [ ] project other");
  assert.equal(checklistFor(root, "nope").text, "- [ ] project other");
  assert.deepEqual(checklistPaths(root, "nope"), checklistPaths(root, "other"));
});

test("checklistBlock format", () => {
  const root = tempProject();
  write(projectFile(root, "wiring"), "- [ ] one\n- [ ] two\n");
  assert.equal(
    checklistBlock(root, "wiring"),
    "## Definition of done (wiring)\n\n" +
      "Before you call done, check every item. Say in your done summary which items you could not meet and why.\n\n" +
      "- [ ] one\n- [ ] two\n",
  );
  // Unknown kinds are labelled as other.
  assert.match(checklistBlock(root, "weird"), /^## Definition of done \(other\)\n\n/);
});

test("empty result when no file exists at any level", async (t) => {
  // Point the module at a copy whose default folder is empty.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-checklists-mod-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.mkdirSync(path.join(dir, "checklists"));
  fs.copyFileSync(
    path.join(repoDefaults, "..", "src", "checklists.js"),
    path.join(dir, "src", "checklists.js"),
  );
  const mod = await import(path.join(dir, "src", "checklists.js"));
  const root = tempProject();
  for (const kind of KINDS) {
    assert.deepEqual(mod.checklistFor(root, kind), { kind, text: "", source: null });
    assert.equal(mod.checklistBlock(root, kind), "");
  }
  t.diagnostic("module copy with no defaults returns empty");
});

test("text is cut at 16 KB", () => {
  const root = tempProject();
  write(projectFile(root, "ui"), "x".repeat(MAX_CHECKLIST_BYTES + 5000));
  const got = checklistFor(root, "ui");
  assert.equal(MAX_CHECKLIST_BYTES, 16 * 1024);
  assert.equal(got.text.length, MAX_CHECKLIST_BYTES);

  // A multi-byte character split by the cut is dropped, not mangled.
  write(projectFile(root, "ui"), "a" + "é".repeat(MAX_CHECKLIST_BYTES));
  const text = checklistFor(root, "ui").text;
  assert.ok(Buffer.byteLength(text, "utf8") <= MAX_CHECKLIST_BYTES);
  assert.equal(text.includes("�"), false);
  assert.equal(text.length, 1 + (MAX_CHECKLIST_BYTES - 1 - 1) / 2);
});
