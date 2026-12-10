// The Dashboard's Diffs snapshot: the Diffs pane's task list (state, id,
// "+A -D", title) without the file detail. Totals come from the diffstat
// endpoint only; no full diff is fetched here. Every row and the header open
// the Diffs pane, a row with its task selected (#/p/<key>/diffs?task=<id>).
import { useMemo } from "react";
import type { ProjectKey } from "../../../shared/types.ts";
import { buildHash } from "../../router.ts";
import { useStore } from "../../store.ts";
import { Panel } from "../../ui/Panel.tsx";
import { TaskRow, isSampleMode, listedTasks, sampleTotals } from "../diffs/index.tsx";
import { useTaskTotals } from "../diffs/totals.ts";
import "../diffs/diffs.css";

export interface DiffsSnapshotProps {
  project: ProjectKey;
}

export function DiffsSnapshot({ project }: DiffsSnapshotProps) {
  const builders = useStore((state) => state.snapshot?.builders);
  const sample = useMemo(() => isSampleMode(), []);

  const tasks = useMemo(() => listedTasks(builders, project), [builders, project]);
  const ids = useMemo(() => tasks.map((task) => task.id), [tasks]);
  const listKey = ids.join(",");
  const runningKey = useMemo(
    () => tasks.filter((task) => task.state === "running").map((task) => task.id).join(","),
    [tasks],
  );
  const sampleData = useMemo(
    () => (sample ? sampleTotals(ids) : null),
    // listKey stands for ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sample, listKey],
  );
  const totals = useTaskTotals(ids, listKey, runningKey, sampleData);

  const paneHash = buildHash({ kind: "pane", project, pane: "diffs" });

  return (
    <Panel
      title="Diffs"
      className="dash-snap dash-diffs"
      region
      count={tasks.length}
      titleHref={paneHash}
      titleLinkHint="Open the Diffs pane"
    >
      <div className="dash-snap-scroll">
        {tasks.length === 0 ? (
          <p className="dash-snap-empty">No diffs yet.</p>
        ) : (
          <ul className="diffs-task-list" aria-label="Tasks with changes">
            {tasks.map((task) => (
              <TaskRow
                key={task.id}
                builder={task}
                totals={totals[task.id] ?? null}
                href={`${paneHash}?task=${encodeURIComponent(task.id)}`}
              />
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}
