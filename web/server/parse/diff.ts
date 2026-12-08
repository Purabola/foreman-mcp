// Turn `git diff` output into FileDiff[] for the Diffs pane.
//
// Pure: text in, data out. Covers what `git diff base..branch` produces for a
// task: new files, deletions, renames, binary files, any number of hunks, and
// the "\ No newline at end of file" marker (which is not a line of the file).
import type { DiffHunk, FileDiff } from "../../shared/types.ts";

const HUNK = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DEV_NULL = "/dev/null";

// Git quotes a path as a C-style string when it holds spaces, tabs or
// non-ASCII bytes. Undo that when we can, and fall back to stripping quotes.
function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const value: unknown = JSON.parse(s);
      if (typeof value === "string") return value;
    } catch {
      /* git also quotes paths JSON cannot read; strip the quotes below */
    }
    return s.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return s;
}

function stripPrefix(p: string): string {
  return p.startsWith("a/") || p.startsWith("b/") ? p.slice(2) : p;
}

// "--- a/src/x.ts" (the caller already cut the marker) or "/dev/null".
function headerPath(raw: string): string | null {
  let rest = raw;
  const tab = rest.indexOf("\t"); // traditional diffs append a timestamp
  if (tab >= 0) rest = rest.slice(0, tab);
  const value = unquote(rest);
  return value === DEV_NULL ? null : stripPrefix(value);
}

// "a/x b/x" from the line after "diff --git ".
function gitPair(rest: string): { a: string | null; b: string | null } {
  if (rest.startsWith('"')) {
    const quoted = rest.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/);
    if (quoted) return { a: stripPrefix(unquote(quoted[1])), b: stripPrefix(unquote(quoted[2])) };
  }
  const cut = rest.indexOf(" b/");
  if (cut >= 0) return { a: rest.slice(2, cut), b: rest.slice(cut + 3) };
  const greedy = rest.match(/^a\/(.*?) b\/(.*)$/);
  if (greedy) return { a: greedy[1], b: greedy[2] };
  const parts = rest.split(" ");
  if (parts.length === 2) return { a: stripPrefix(parts[0]), b: stripPrefix(parts[1]) };
  return { a: null, b: null };
}

export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let minusPath: string | null | undefined;
  let plusPath: string | null | undefined;

  // Starts a new file diff. It returns the file instead of assigning the
  // outer `file`, so the control-flow analysis can see that assignment at the
  // call site (an assignment inside a closure is invisible to it).
  const begin = (): FileDiff => {
    const fresh: FileDiff = { path: "", status: "modified", additions: 0, deletions: 0, binary: false, hunks: [] };
    files.push(fresh);
    hunk = null;
    oldLeft = 0;
    newLeft = 0;
    minusPath = undefined;
    plusPath = undefined;
    return fresh;
  };

  // A /dev/null on either side decides added or deleted. `rename` wins.
  const applyPaths = (target: FileDiff): void => {
    if (minusPath === null && plusPath) {
      if (target.status !== "renamed") target.status = "added";
      target.path = plusPath;
    } else if (plusPath === null && minusPath) {
      if (target.status !== "renamed") target.status = "deleted";
      target.path = minusPath;
    } else if (plusPath) {
      target.path = plusPath;
    } else if (minusPath) {
      target.path = minusPath;
    }
  };

  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

    if (line.startsWith("diff --git ")) {
      file = begin();
      const pair = gitPair(line.slice("diff --git ".length));
      const name = pair.b ?? pair.a;
      if (name) file.path = name;
      continue;
    }

    // Inside a hunk, take exactly the number of lines the @@ header promised.
    // That keeps a removed line that looks like "--- x" inside the hunk.
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      const marker = line.charAt(0);
      if (marker === "+") {
        hunk.lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
        if (file) file.additions++;
        newLeft--;
        continue;
      }
      if (marker === "-") {
        hunk.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
        if (file) file.deletions++;
        oldLeft--;
        continue;
      }
      hunk.lines.push({ kind: "ctx", text: marker === " " ? line.slice(1) : line, oldNo: oldNo++, newNo: newNo++ });
      oldLeft--;
      newLeft--;
      continue;
    }

    if (line.startsWith("@@")) {
      const m = HUNK.exec(line);
      if (!m || !file) continue;
      oldNo = Number(m[1]);
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newNo = Number(m[3]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }

    if (line.startsWith("--- ")) {
      if (!file || plusPath !== undefined) file = begin();
      minusPath = headerPath(line.slice(4));
      hunk = null;
      continue;
    }

    if (line.startsWith("+++ ")) {
      if (!file) file = begin();
      plusPath = headerPath(line.slice(4));
      applyPaths(file);
      continue;
    }

    if (!file) continue;
    if (line.startsWith("\\")) continue;

    if (line.startsWith("new file mode")) {
      file.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.oldPath = unquote(line.slice("rename from ".length));
      file.status = "renamed";
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.path = unquote(line.slice("rename to ".length));
      file.status = "renamed";
      continue;
    }
    if (line.startsWith("copy from ")) {
      file.oldPath = unquote(line.slice("copy from ".length));
      continue;
    }
    if (line.startsWith("copy to ")) {
      file.path = unquote(line.slice("copy to ".length));
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch") || line === "Binary files differ") {
      file.binary = true;
      if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
        const body = line.slice("Binary files ".length, -" differ".length);
        const sides = body.split(" and ");
        if (sides.length === 2) {
          const left = sides[0].trim();
          const right = sides[1].trim();
          if (right !== DEV_NULL) {
            if (!file.path) file.path = stripPrefix(right);
          } else if (left !== DEV_NULL && !file.path) {
            file.path = stripPrefix(left);
          }
        }
      }
      continue;
    }

    // Guard against a hand-edited diff whose counts are off: still take the
    // obvious content lines instead of dropping them.
    if (hunk) {
      const marker = line.charAt(0);
      if (marker === "+") {
        hunk.lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
        file.additions++;
      } else if (marker === "-") {
        hunk.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
        file.deletions++;
      } else if (marker === " ") {
        hunk.lines.push({ kind: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
      }
    }
  }

  return files.filter((f) => f.path !== "" || f.hunks.length > 0 || f.binary);
}
