// Sample task diffs for `?sample` mode. Not real foreman state.
// Only the Diffs pane reads this: the sample snapshot has builders but no
// server behind it, so a fetch for /api/tasks/:id/diff would never answer.
import type { DiffHunk, DiffLine, FileDiff, TaskDiff } from "../../../shared/types.ts";

type Row = [kind: DiffLine["kind"], text: string];

/** Turns kind/text rows into numbered lines, continuing from the hunk start. */
function hunk(header: string, rows: Row[], oldStart: number, newStart: number): DiffHunk {
  let oldNo = oldStart;
  let newNo = newStart;
  const lines = rows.map(([kind, text]) => {
    const line: DiffLine = { kind, text };
    if (kind !== "add") {
      line.oldNo = oldNo;
      oldNo += 1;
    }
    if (kind !== "del") {
      line.newNo = newNo;
      newNo += 1;
    }
    return line;
  });
  return { header, lines };
}

function counts(hunks: DiffHunk[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const part of hunks) {
    for (const line of part.lines) {
      if (line.kind === "add") additions += 1;
      if (line.kind === "del") deletions += 1;
    }
  }
  return { additions, deletions };
}

interface FileInput {
  path: string;
  oldPath?: string;
  status: FileDiff["status"];
  hunks?: DiffHunk[];
  binary?: boolean;
}

function file(input: FileInput): FileDiff {
  const hunks = input.hunks ?? [];
  const { additions, deletions } = counts(hunks);
  return {
    path: input.path,
    ...(input.oldPath === undefined ? {} : { oldPath: input.oldPath }),
    status: input.status,
    additions,
    deletions,
    binary: input.binary ?? false,
    hunks,
  };
}

const httpsHead = hunk(
  "@@ -18,7 +18,9 @@ import { createStore } from \"./store.ts\";",
  [
    ["ctx", "export interface ServerOptions {"],
    ["ctx", "  home?: string;"],
    ["del", "  port?: number;"],
    ["add", "  port?: number;"],
    ["add", "  host?: string;"],
    ["add", "  now?: () => number;"],
    ["ctx", "}"],
    ["ctx", ""],
  ],
  18,
  18,
);

const httpsRoutes = hunk(
  "@@ -104,9 +106,22 @@ function route(req: Request, url: URL) {",
  [
    ["ctx", "  if (url.pathname === \"/api/events\") {"],
    ["ctx", "    return streamEvents(res, store);"],
    ["ctx", "  }"],
    ["add", ""],
    ["add", "  if (method === \"GET\" && parts.length === 4 && action === \"diff\") {"],
    ["add", "    const diff = store.taskDiff(id);"],
    ["add", "    if (!diff) throw new HttpError(404, `unknown task ${id}`);"],
    ["add", "    sendJson(res, 200, diff);"],
    ["add", "    return;"],
    ["add", "  }"],
    ["ctx", ""],
    ["ctx", "  throw new HttpError(404, `no route for ${url.pathname}`);"],
    ["ctx", "}"],
  ],
  104,
  106,
);

const storeDiffHunk = hunk(
  "@@ -727,11 +727,18 @@ export function createStore(options: StoreOptions = {}): Store {",
  [
    ["ctx", "    taskDiff(taskId: string): TaskDiff | null {"],
    ["ctx", "      const meta = metaOf(taskId);"],
    ["ctx", "      if (!meta) return null;"],
    ["del", "      const empty: TaskDiff = { task: taskId, files: [] };"],
    ["add", "      const empty: TaskDiff = { task: taskId, files: [], truncated: false };"],
    ["ctx", "      const project = str(meta.project);"],
    ["ctx", "      const branch = str(meta.branch);"],
    ["ctx", "      const base = str(meta.base);"],
    ["add", "      if (!project || !branch || !base) return empty;"],
    ["ctx", "      let raw = \"\";"],
  ],
  727,
  727,
);

const xmlHunk = hunk(
  "@@ -0,0 +1,41 @@",
  [
    ["add", "// Tolerant XML reader for OpenCode session files."],
    ["add", "// Never throws: a broken file becomes an empty result and an error note."],
    ["add", "export interface XmlNode {"],
    ["add", "  name: string;"],
    ["add", "  attrs: Record<string, string>;"],
    ["add", "  children: XmlNode[];"],
    ["add", "  text: string;"],
    ["add", "}"],
    ["add", ""],
    ["add", "export function parseXml(source: string): XmlNode | null {"],
    ["add", "  const trimmed = source.trim();"],
    ["add", "  if (trimmed.length === 0) return null;"],
    ["add", "  return new Parser(trimmed).read();"],
    ["add", "}"],
  ],
  0,
  1,
);

const renamedHunk = hunk(
  "@@ -1,4 +1,4 @@",
  [
    ["del", "# Web dashboard"],
    ["add", "# Web dashboard plan"],
    ["ctx", ""],
    ["ctx", "The dashboard is a Vite app under `web/app`, served by `web/server`."],
  ],
  1,
  1,
);

const renamedOldHunk = hunk(
  "@@ -22,3 +22,3 @@ ## Panes",
  [
    ["ctx", "Each pane lives in `web/app/panes/<name>/` and keeps its named export."],
    ["del", "Diffs is a later phase."],
    ["add", "Diffs shows one card per changed file, newest task first."],
    ["ctx", ""],
  ],
  22,
  22,
);

const tm4: TaskDiff = {
  task: "tm4",
  truncated: false,
  files: [
    file({ path: "web/server/http.ts", status: "modified", hunks: [httpsHead, httpsRoutes] }),
    file({ path: "web/server/store.ts", status: "modified", hunks: [storeDiffHunk] }),
    file({ path: "web/server/parse/xml.ts", status: "added", hunks: [xmlHunk] }),
    file({
      path: "web/server/legacy.ts",
      status: "deleted",
      hunks: [
        hunk(
          "@@ -1,6 +0,0 @@",
          [
            ["del", "// Kept for the old file-based dashboard. Removed with the SSE server."],
            ["del", "export function readSnapshotFile(path: string): string {"],
            ["del", "  return readFileSync(path, \"utf8\");"],
            ["del", "}"],
            ["del", ""],
            ["del", "export const LEGACY_VERSION = 1;"],
          ],
          1,
          0,
        ),
      ],
    }),
    file({
      path: "docs/web-dashboard-plan.md",
      oldPath: "docs/plan.md",
      status: "renamed",
      hunks: [renamedHunk, renamedOldHunk],
    }),
    file({ path: "web/public/icon.png", status: "added", binary: true }),
  ],
};

const cssLines = Array.from({ length: 410 }, (_unused, index): Row => [
  "add",
  `.app-foundation-${index + 1} { color: var(--text); }`,
]);

const tm1: TaskDiff = {
  task: "tm1",
  truncated: false,
  files: [
    file({
      path: "web/app/tokens.css",
      status: "added",
      hunks: [
        hunk(
          "@@ -0,0 +1,12 @@",
          [
            ["add", ":root {"],
            ["add", "  --bg: #141413;"],
            ["add", "  --panel: #1f1e1d;"],
            ["add", "  --text: #e8e6dc;"],
            ["add", "  --muted: #9c9a92;"],
            ["add", "  --accent: #d97757;"],
            ["add", "  --ok: #7dbe7f;"],
            ["add", "  --err: #f25a5a;"],
            ["add", "  --diff-add-bg: rgba(125, 190, 127, 0.12);"],
            ["add", "  --diff-del-bg: rgba(242, 90, 90, 0.12);"],
            ["add", "}"],
          ],
          0,
          1,
        ),
      ],
    }),
    file({
      path: "web/app/store.ts",
      status: "added",
      hunks: [hunk(`@@ -0,0 +1,${cssLines.length} @@`, cssLines, 0, 1)],
    }),
    file({
      path: "web/app/ui/ActionRow.tsx",
      status: "modified",
      hunks: [
        hunk(
          "@@ -99,7 +99,11 @@ export interface ActionRowProps {",
          [
            ["ctx", "export function ActionRow({ action, maxLines = 2 }: ActionRowProps) {"],
            ["del", "  const [open, setOpen] = useState(false);"],
            ["add", "  const [expanded, setExpanded] = useState(false);"],
            ["ctx", "  const clip = clipOutput(action.output ?? \"\", maxLines);"],
            ["add", "  const canExpand = clip.hidden.length > 0;"],
            ["ctx", ""],
            ["ctx", "  return ("],
          ],
          99,
          99,
        ),
      ],
    }),
    file({
      path: "web/app/app.css",
      status: "modified",
      hunks: [
        hunk(
          "@@ -44,6 +44,14 @@",
          [
            ["ctx", "/* ── shell ── */"],
            ["ctx", ""],
            ["add", ".app {"],
            ["add", "  display: grid;"],
            ["add", "  grid-template-columns: var(--sidebar-w) minmax(0, 1fr);"],
            ["add", "  grid-template-rows: minmax(0, 1fr) var(--statusbar-h);"],
            ["add", "  height: 100%;"],
            ["add", "}"],
            ["ctx", ""],
          ],
          44,
          44,
        ),
      ],
    }),
  ],
};

const tm2: TaskDiff = {
  task: "tm2",
  truncated: true,
  files: [
    file({
      path: "web/app/panes/dashboard/index.tsx",
      status: "modified",
      hunks: [
        hunk(
          "@@ -12,8 +12,14 @@ import { useStore } from \"../../store.ts\";",
          [
            ["ctx", "export function DashboardPane() {"],
            ["del", "  const snapshot = useStore((state) => state.snapshot);"],
            ["add", "  const snapshot = useStore((state) => state.snapshot);"],
            ["add", "  const builders = snapshot?.builders ?? [];"],
            ["add", "  const plan = snapshot?.plans[0];"],
            ["add", "  const running = builders.filter((b) => b.state === \"running\");"],
            ["ctx", ""],
            ["ctx", "  return ("],
          ],
          12,
          12,
        ),
      ],
    }),
    file({
      path: "web/app/app.css",
      status: "modified",
      hunks: [
        hunk(
          "@@ -300,6 +300,18 @@",
          [
            ["ctx", ".panel-right {"],
            ["ctx", "  margin-left: auto;"],
            ["ctx", "}"],
            ["add", ""],
            ["add", ".plan-bar {"],
            ["add", "  display: flex;"],
            ["add", "  gap: 2px;"],
            ["add", "  height: 6px;"],
            ["add", "}"],
            ["add", ""],
            ["add", ".plan-bar-cell {"],
            ["add", "  flex: 1 1 0;"],
            ["add", "  background: var(--border);"],
            ["add", "}"],
            ["ctx", ""],
          ],
          300,
          300,
        ),
      ],
    }),
  ],
};

/** One diff per sample builder id that the pane can list. */
export const sampleTaskDiffs: Record<string, TaskDiff> = {
  tm1,
  tm2,
  tm4,
};
