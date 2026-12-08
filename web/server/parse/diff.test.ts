import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedDiff } from "./diff.ts";

test("a modified file: two hunks with line numbers and counts", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,4 +1,5 @@",
    " one",
    "-two",
    "+TWO",
    "+two and a half",
    " three",
    " four",
    "@@ -10,3 +11,2 @@ export const x = 1",
    " ten",
    "-eleven",
    " twelve",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  const file = files[0];
  assert.equal(file.path, "src/a.ts");
  assert.equal(file.status, "modified");
  assert.equal(file.binary, false);
  assert.equal(file.additions, 2);
  assert.equal(file.deletions, 2);
  assert.equal(file.hunks.length, 2);

  const [first, second] = file.hunks;
  assert.equal(first.header, "@@ -1,4 +1,5 @@");
  assert.deepEqual(first.lines[0], { kind: "ctx", text: "one", oldNo: 1, newNo: 1 });
  assert.deepEqual(first.lines[1], { kind: "del", text: "two", oldNo: 2 });
  assert.deepEqual(first.lines[2], { kind: "add", text: "TWO", newNo: 2 });
  assert.deepEqual(first.lines[3], { kind: "add", text: "two and a half", newNo: 3 });
  assert.deepEqual(first.lines[5], { kind: "ctx", text: "four", oldNo: 4, newNo: 5 });

  assert.equal(second.header, "@@ -10,3 +11,2 @@ export const x = 1");
  assert.deepEqual(second.lines[1], { kind: "del", text: "eleven", oldNo: 11 });
  assert.deepEqual(second.lines[2], { kind: "ctx", text: "twelve", oldNo: 12, newNo: 12 });
});

test("an added file: /dev/null and new file mode", () => {
  const diff = [
    "diff --git a/new.md b/new.md",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/new.md",
    "@@ -0,0 +1,2 @@",
    "+# Title",
    "+Body",
    "",
  ].join("\n");

  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.path, "new.md");
  assert.equal(file.status, "added");
  assert.equal(file.additions, 2);
  assert.equal(file.deletions, 0);
  assert.equal(file.oldPath, undefined);
  assert.deepEqual(file.hunks[0].lines[0], { kind: "add", text: "# Title", newNo: 1 });
  assert.deepEqual(file.hunks[0].lines[1], { kind: "add", text: "Body", newNo: 2 });
});

test("a deleted file", () => {
  const diff = [
    "diff --git a/old.txt b/old.txt",
    "deleted file mode 100644",
    "index 4444444..0000000",
    "--- a/old.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
    "",
  ].join("\n");

  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.path, "old.txt");
  assert.equal(file.status, "deleted");
  assert.equal(file.deletions, 1);
  assert.equal(file.additions, 0);
  assert.deepEqual(file.hunks[0].lines[0], { kind: "del", text: "bye", oldNo: 1 });
});

test("a renamed file with edits and a pure rename", () => {
  const withEdits = [
    "diff --git a/src/old.ts b/src/new.ts",
    "similarity index 60%",
    "rename from src/old.ts",
    "rename to src/new.ts",
    "index 5555555..6666666 100644",
    "--- a/src/old.ts",
    "+++ b/src/new.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/docs/a.md b/docs/b.md",
    "similarity index 100%",
    "rename from docs/a.md",
    "rename to docs/b.md",
    "",
  ].join("\n");

  const [edited, moved] = parseUnifiedDiff(withEdits);
  assert.equal(edited.status, "renamed");
  assert.equal(edited.path, "src/new.ts");
  assert.equal(edited.oldPath, "src/old.ts");
  assert.equal(edited.additions, 1);
  assert.equal(edited.deletions, 1);

  assert.equal(moved.status, "renamed");
  assert.equal(moved.path, "docs/b.md");
  assert.equal(moved.oldPath, "docs/a.md");
  assert.equal(moved.hunks.length, 0);
  assert.equal(moved.additions, 0);
});

test("binary files", () => {
  const both = [
    "diff --git a/img/logo.png b/img/logo.png",
    "index 7777777..8888888 100644",
    "Binary files a/img/logo.png and b/img/logo.png differ",
    "diff --git a/asset.bin b/asset.bin",
    "new file mode 100644",
    "GIT binary patch",
    "literal 12",
    "ScmYpQ0RUxBl",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(both);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, "img/logo.png");
  assert.equal(files[0].binary, true);
  assert.equal(files[0].hunks.length, 0);
  assert.equal(files[1].path, "asset.bin");
  assert.equal(files[1].binary, true);
  assert.equal(files[1].status, "added");
});

test("the no-newline marker is not a line of the file", () => {
  const diff = [
    "diff --git a/t.txt b/t.txt",
    "--- a/t.txt",
    "+++ b/t.txt",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-last",
    "\\ No newline at end of file",
    "+last line",
    "\\ No newline at end of file",
    "",
  ].join("\n");

  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.additions, 1);
  assert.equal(file.deletions, 1);
  assert.equal(file.hunks[0].lines.length, 3);
  assert.ok(file.hunks[0].lines.every((line) => !line.text.startsWith("\\")));
});

test("several files and quoted paths with spaces", () => {
  const diff = [
    'diff --git "a/my file.txt" "b/my file.txt"',
    '--- "a/my file.txt"',
    '+++ "b/my file.txt"',
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/second.ts b/second.ts",
    "--- a/second.ts",
    "+++ b/second.ts",
    "@@ -1 +1 @@",
    " x",
    "",
  ].join("\n");

  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, "my file.txt");
  assert.equal(files[1].path, "second.ts");
});

test("a diff without the git header still parses", () => {
  const diff = ["--- a/x.txt", "+++ b/x.txt", "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.path, "x.txt");
  assert.equal(file.status, "modified");
  assert.equal(file.additions, 1);
  assert.equal(file.deletions, 1);
});

test("a removed line that starts with -- stays inside its hunk", () => {
  const diff = [
    "diff --git a/q.sql b/q.sql",
    "--- a/q.sql",
    "+++ b/q.sql",
    "@@ -1,2 +1,1 @@",
    " select 1",
    "--- not a header",
    "",
  ].join("\n");

  const [file] = parseUnifiedDiff(diff);
  assert.equal(file.hunks.length, 1);
  assert.deepEqual(file.hunks[0].lines[1], { kind: "del", text: "-- not a header", oldNo: 2 });
  assert.equal(file.deletions, 1);
});
