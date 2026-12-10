// "+A -D" totals for a list of tasks, from GET /api/tasks/:id/diffstat only
// (no diff text). The Dashboard's Diffs snapshot uses it; the Diffs pane has
// its own loader because it also fetches the selected task's full diff.
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskDiffStat } from "../../../shared/types.ts";
import { getTaskDiffStat } from "../../api.ts";

export interface Totals {
  added: number;
  deleted: number;
}

/** How many totals requests may run at once. */
const CONCURRENCY = 2;
/** How often the totals of running tasks are fetched again. */
const REFRESH_MS = 30_000;

/**
 * Totals for `ids` (joined in `listKey`), at most CONCURRENCY requests at a
 * time. The ids in `runningKey` (comma-joined) are fetched again every
 * REFRESH_MS, because a running task's counts change. A failed id is not
 * retried. In sample mode nothing is fetched and `sample` is returned.
 */
export function useTaskTotals(
  ids: readonly string[],
  listKey: string,
  runningKey: string,
  sample: Record<string, Totals> | null = null,
): Record<string, Totals> {
  const [totals, setTotals] = useState<Record<string, Totals>>({});
  const totalsRef = useRef(totals);
  totalsRef.current = totals;

  const queue = useRef<string[]>([]);
  const running = useRef(0);
  const inflight = useRef(new Set<string>());
  const failed = useRef(new Set<string>());
  const due = useRef(new Set<string>());
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const keep = useCallback((stat: TaskDiffStat, id: string) => {
    if (!alive.current) return;
    setTotals((previous) => {
      const old = previous[id];
      if (old !== undefined && old.added === stat.added && old.deleted === stat.deleted) return previous;
      return { ...previous, [id]: { added: stat.added, deleted: stat.deleted } };
    });
  }, []);

  const pump = useCallback(() => {
    while (running.current < CONCURRENCY && queue.current.length > 0) {
      const id = queue.current.shift() as string;
      const known = totalsRef.current[id] !== undefined && !due.current.has(id);
      if (known || inflight.current.has(id)) continue;
      due.current.delete(id);
      inflight.current.add(id);
      running.current += 1;
      getTaskDiffStat(id)
        .then(
          (stat) => {
            failed.current.delete(id);
            keep(stat, id);
          },
          () => {
            failed.current.add(id);
          },
        )
        .finally(() => {
          inflight.current.delete(id);
          running.current -= 1;
          if (alive.current) pump();
        });
    }
  }, [keep]);

  useEffect(() => {
    if (sample !== null) return;
    queue.current = ids.filter((id) => totalsRef.current[id] === undefined && !failed.current.has(id));
    pump();
    return () => {
      queue.current = [];
    };
    // listKey stands for ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey, sample === null, pump]);

  useEffect(() => {
    if (sample !== null || runningKey === "") return;
    const runningIds = runningKey.split(",");
    const timer = setInterval(() => {
      const stale = runningIds.filter((id) => !failed.current.has(id));
      for (const id of stale) due.current.add(id);
      queue.current = [...queue.current, ...stale.filter((id) => !queue.current.includes(id))];
      pump();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [runningKey, sample === null, pump]);

  return sample ?? totals;
}
