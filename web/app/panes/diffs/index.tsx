import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ActionStatus, Builder, TaskDiff, TaskDiffStat, TaskState } from "../../../shared/types.ts";
import { getTaskDiff, getTaskDiffStat } from "../../api.ts";
import { useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { StatusDot } from "../../ui/StatusDot.tsx";
import { Tag } from "../../ui/Tag.tsx";
import type { TagTone } from "../../ui/Tag.tsx";
import { Button } from "../../ui/Button.tsx";
import { DiffFile } from "../../ui/DiffFile.tsx";
import { sampleTaskDiffs } from "./sampleDiffs.ts";
import type { Totals } from "./totals.ts";
import "./diffs.css";

const REFRESH_MS = 10_000;

/** The task states this pane lists, in the order the dot maps them. */
export const LISTED_STATES: readonly TaskState[] = ["running", "done", "stopped", "merged"];

const DOT_STATUS: Record<string, ActionStatus> = {
  running: "running",
  done: "ok",
  stopped: "waiting",
  merged: "ok",
};

/** The same state as a word in a Tag, so the dot's colour is never the only cue. */
const STATE_TAG: Record<string, TagTone> = {
  running: "accent",
  done: "ok",
  stopped: "warn",
  merged: "ok",
};

interface DiffEntry {
  /** The task this entry belongs to. Only the selected task keeps a body. */
  id: string;
  /** Bumped by Refresh; a response for an older tick never overwrites a newer one. */
  tick: number;
  state: "loading" | "ok" | "error";
  diff?: TaskDiff;
  message?: string;
  fetchedAt?: number;
}

/** How many list-total requests may run at once. */
const TOTALS_CONCURRENCY = 2;
/** How often the totals of running tasks in the list are fetched again. */
const TOTALS_REFRESH_MS = 30_000;

export function isSampleMode(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("sample");
}

/** Splits a hash like "#/p/key/diffs?task=x" into its path and its query. */
function splitHash(hash: string): { path: string; params: URLSearchParams } {
  const question = hash.indexOf("?");
  if (question === -1) return { path: hash, params: new URLSearchParams() };
  return { path: hash.slice(0, question), params: new URLSearchParams(hash.slice(question + 1)) };
}

/**
 * The selected task lives only in the hash query: #/p/<key>/diffs?task=<id>,
 * the link shape other panes build. A ?task in location.search is ignored.
 */
function taskFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const id = splitHash(window.location.hash).params.get("task");
  return id !== null && id.length > 0 ? id : null;
}

function writeTaskToHash(id: string): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("task");
  const { path, params } = splitHash(url.hash);
  params.set("task", id);
  // replaceState fires no hashchange, and the router ignores the query.
  url.hash = `${path}?${params.toString()}`;
  window.history.replaceState(window.history.state, "", url.toString());
}

/** Older builds wrote ?task to location.search. Drop it so it never wins. */
function dropTaskFromSearch(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("task")) return;
  url.searchParams.delete("task");
  window.history.replaceState(window.history.state, "", url.toString());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function totalsOf(diff: TaskDiff): Totals {
  let added = 0;
  let deleted = 0;
  for (const file of diff.files) {
    added += file.additions;
    deleted += file.deletions;
  }
  return { added, deleted };
}

function formatTime(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

export function sampleTotals(ids: readonly string[]): Record<string, Totals> {
  const totals: Record<string, Totals> = {};
  for (const id of ids) {
    const diff = sampleTaskDiffs[id];
    if (diff !== undefined) totals[id] = totalsOf(diff);
  }
  return totals;
}

/**
 * Loads diffs for the pane. Only the selected task gets its full diff, and
 * `tick` refetches it (Refresh and the running-task timer). The other listed
 * tasks get only their "+A -D" totals (GET .../diffstat, no diff text), in
 * the background, at most TOTALS_CONCURRENCY at a time, after the selected
 * one settles. The totals of running tasks (`runningKey`) are fetched again
 * every TOTALS_REFRESH_MS. One request per id and kind is in flight at a time.
 */
function useTaskDiffs(
  listIds: string[],
  listKey: string,
  selectedId: string | null,
  tick: number,
  sample: boolean,
  runningKey = "",
): { entry: DiffEntry | undefined; totals: Record<string, Totals> } {
  const [entry, setEntry] = useState<DiffEntry | undefined>(undefined);
  const [totals, setTotals] = useState<Record<string, Totals>>({});
  const totalsRef = useRef(totals);
  totalsRef.current = totals;

  const inflight = useRef(new Map<string, Promise<TaskDiff>>());
  const statInflight = useRef(new Map<string, Promise<TaskDiffStat>>());
  const queue = useRef<string[]>([]);
  const running = useRef(0);
  const failed = useRef(new Set<string>());
  /** Ids whose totals are due again (a running task): fetched even though known. */
  const due = useRef(new Set<string>());

  const load = useCallback((id: string): Promise<TaskDiff> => {
    const existing = inflight.current.get(id);
    if (existing !== undefined) return existing;
    const request = getTaskDiff(id).finally(() => {
      inflight.current.delete(id);
    });
    inflight.current.set(id, request);
    return request;
  }, []);

  const loadStat = useCallback((id: string): Promise<TaskDiffStat> => {
    const existing = statInflight.current.get(id);
    if (existing !== undefined) return existing;
    const request = getTaskDiffStat(id).finally(() => {
      statInflight.current.delete(id);
    });
    statInflight.current.set(id, request);
    return request;
  }, []);

  const keepTotals = useCallback((id: string, diff: TaskDiff | Totals) => {
    const next = "files" in diff ? totalsOf(diff) : { added: diff.added, deleted: diff.deleted };
    setTotals((previous) => {
      const old = previous[id];
      if (old !== undefined && old.added === next.added && old.deleted === next.deleted) return previous;
      return { ...previous, [id]: next };
    });
  }, []);

  // The selected task: a full diff. Moving the selection drops the old body.
  useEffect(() => {
    if (sample || selectedId === null) return;
    const id = selectedId;
    let live = true;
    setEntry((previous) => {
      // Keep the last good diff visible while a refresh is in flight.
      const same = previous !== undefined && previous.id === id;
      return {
        id,
        tick,
        state: "loading",
        ...(same && previous.diff !== undefined ? { diff: previous.diff } : {}),
        ...(same && previous.fetchedAt !== undefined ? { fetchedAt: previous.fetchedAt } : {}),
      };
    });
    load(id).then(
      (diff) => {
        failed.current.delete(id);
        keepTotals(id, diff);
        if (live) setEntry({ id, tick, state: "ok", diff, fetchedAt: Date.now() });
      },
      (error: unknown) => {
        if (!live) return;
        setEntry((previous) => ({
          id,
          tick,
          state: "error",
          message: errorMessage(error),
          ...(previous?.id === id && previous.diff !== undefined ? { diff: previous.diff } : {}),
          ...(previous?.id === id && previous.fetchedAt !== undefined ? { fetchedAt: previous.fetchedAt } : {}),
        }));
      },
    );
    return () => {
      live = false;
    };
  }, [selectedId, tick, sample, load, keepTotals]);

  const pump = useCallback(() => {
    while (running.current < TOTALS_CONCURRENCY && queue.current.length > 0) {
      const id = queue.current.shift() as string;
      const known = totalsRef.current[id] !== undefined && !due.current.has(id);
      if (known || inflight.current.has(id) || statInflight.current.has(id)) continue;
      due.current.delete(id);
      running.current += 1;
      loadStat(id)
        .then(
          (stat) => {
            failed.current.delete(id);
            keepTotals(id, stat);
          },
          () => {
            // No retry loop: the row shows no counts until the task is opened.
            failed.current.add(id);
          },
        )
        .finally(() => {
          running.current -= 1;
          pump();
        });
    }
  }, [loadStat, keepTotals]);

  const selectedSettled = selectedId === null || (entry?.id === selectedId && entry.state !== "loading");

  // List totals for the other tasks, once the selected diff has settled.
  useEffect(() => {
    if (sample || !selectedSettled) return;
    queue.current = listIds.filter(
      (id) => id !== selectedId && totalsRef.current[id] === undefined && !failed.current.has(id),
    );
    pump();
    return () => {
      queue.current = [];
    };
    // listKey stands for listIds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey, selectedId, selectedSettled, sample, pump]);

  // A running task's counts change while it works: fetch them again now and then.
  useEffect(() => {
    if (sample || runningKey === "") return;
    const ids = runningKey.split(",");
    const timer = setInterval(() => {
      const stale = ids.filter((id) => id !== selectedId && !failed.current.has(id));
      for (const id of stale) due.current.add(id);
      queue.current = [...queue.current, ...stale.filter((id) => !queue.current.includes(id))];
      pump();
    }, TOTALS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [runningKey, selectedId, sample, pump]);

  const sampleView = useMemo(() => {
    if (!sample) return null;
    const diff = selectedId === null ? undefined : sampleTaskDiffs[selectedId];
    const sampleEntry: DiffEntry | undefined =
      selectedId === null || diff === undefined
        ? undefined
        : { id: selectedId, tick: 0, state: "ok", diff, fetchedAt: Date.now() };
    return { entry: sampleEntry, totals: sampleTotals(listIds) };
    // listKey stands for listIds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sample, selectedId, listKey]);

  if (sampleView !== null) return sampleView;
  return { entry: entry?.id === selectedId ? entry : undefined, totals };
}

/** Running, done, stopped and merged tasks of a project, newest first. */
export function listedTasks(builders: readonly Builder[] | undefined, project: string | null): Builder[] {
  if (builders === undefined) return [];
  return builders
    .filter((builder) => builder.project === project && LISTED_STATES.includes(builder.state))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export type TaskRowProps = {
  builder: Builder;
  totals: Totals | null;
} & (
  | { selected: boolean; onSelect: (id: string) => void; href?: undefined }
  /** A link instead of a button: the row opens another view (the Dashboard's snapshot). */
  | { href: string; selected?: undefined; onSelect?: undefined }
);

export function TaskRow(props: TaskRowProps) {
  const { builder, totals } = props;
  const dot = DOT_STATUS[builder.state] ?? "ok";
  const content = (
    <>
      <span className="diffs-task-top">
        <StatusDot status={dot} label={builder.state} />
        <Tag tone={STATE_TAG[builder.state] ?? "neutral"}>{builder.state}</Tag>
        <span className="diffs-task-id">{builder.id}</span>
        {totals !== null && (
          <span className="diffs-task-counts">
            <span className="diff-add-count">+{totals.added}</span>
            <span className="diff-del-count">-{totals.deleted}</span>
          </span>
        )}
      </span>
      <span className="diffs-task-title">{builder.title}</span>
    </>
  );
  return (
    <li>
      {props.href !== undefined ? (
        <a className="diffs-task" href={props.href} title={builder.title}>
          {content}
        </a>
      ) : (
        <button
          type="button"
          className="diffs-task"
          aria-current={props.selected ? "true" : undefined}
          title={builder.title}
          onClick={() => props.onSelect(builder.id)}
        >
          {content}
        </button>
      )}
    </li>
  );
}

export function DiffsPane() {
  const snapshot = useStore((state) => state.snapshot);
  const route = useRoute();
  const sample = isSampleMode();
  const anchorBase = useId();

  const [pickedId, setPickedId] = useState<string | null>(() => taskFromHash());
  const [tick, setTick] = useState(0);

  const projects = snapshot?.projects;
  const builders = snapshot?.builders;

  const routedKey = route.kind === "pane" ? route.project : null;
  const activeKey = useMemo(() => {
    if (projects === undefined) return null;
    if (routedKey !== null && projects.some((project) => project.key === routedKey)) {
      return routedKey;
    }
    return projects[0]?.key ?? null;
  }, [projects, routedKey]);

  // Running, done, stopped and merged tasks of this project, newest first.
  const tasks = useMemo(() => listedTasks(builders, activeKey), [builders, activeKey]);

  // A picked id only counts when it is a task of this project (in any state).
  // An id from another project, or one the snapshot does not know, is ignored.
  const selectedId = useMemo(() => {
    if (pickedId === null || builders === undefined) return null;
    const owned = builders.some((builder) => builder.id === pickedId && builder.project === activeKey);
    return owned ? pickedId : null;
  }, [pickedId, builders, activeKey]);

  const fallbackId = useMemo(() => {
    const done = tasks.find((task) => task.state === "done");
    if (done !== undefined) return done.id;
    const running = tasks.find((task) => task.state === "running");
    return running?.id ?? tasks[0]?.id ?? null;
  }, [tasks]);

  const activeId = selectedId ?? fallbackId;

  const listIds = useMemo(() => tasks.map((task) => task.id), [tasks]);
  const listKey = listIds.join(",");

  const runningKey = useMemo(() => tasks.filter((task) => task.state === "running").map((task) => task.id).join(","), [tasks]);
  const { entry, totals: listTotals } = useTaskDiffs(listIds, listKey, activeId, tick, sample, runningKey);

  const activeBuilder = useMemo(() => {
    if (activeId === null) return undefined;
    return builders?.find((builder) => builder.id === activeId);
  }, [builders, activeId]);

  const running = activeBuilder?.state === "running";

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick((value) => value + 1), REFRESH_MS);
    return () => clearInterval(timer);
  }, [running, activeId]);

  // The hash is the only home of the selection; a project switch or a link
  // changes the hash, and with it the pick.
  useEffect(() => {
    dropTaskFromSearch();
    const sync = () => setPickedId(taskFromHash());
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const select = (id: string) => {
    setPickedId(id);
    writeTaskToHash(id);
  };

  const jumpTo = (index: number) => {
    if (typeof document === "undefined") return;
    const target = document.getElementById(`${anchorBase}-${index}`);
    if (target === null) return;
    const reduce =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    }
  };

  const diff = entry?.diff;
  const files = diff?.files ?? [];
  const totals = diff === undefined ? null : totalsOf(diff);
  const loading = entry?.state === "loading";
  const failure = entry?.state === "error" ? (entry.message ?? "unknown error") : null;

  return (
    <Panel title="Diffs" count={tasks.length}>
      <div className="diffs-grid">
        <aside className="diffs-tasks">
          <h3 className="diffs-subhead">Tasks</h3>
          {tasks.length === 0 ? (
            <p className="diffs-tasks-empty">
              No tasks yet. A builder appears here when it starts.
            </p>
          ) : (
            <ul className="diffs-task-list">
              {tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  builder={task}
                  selected={task.id === activeId}
                  totals={listTotals[task.id] ?? null}
                  onSelect={select}
                />
              ))}
            </ul>
          )}
        </aside>

        <section className="diffs-main" aria-busy={loading}>
          {activeId === null ? (
            <EmptyState
              title="No tasks in this project"
              body="The left column lists running, done, stopped and merged tasks. Nothing appears until a builder starts."
            />
          ) : (
            <>
              <div className="diffs-head">
                <div className="diffs-head-text">
                  <h3 className="diffs-title" title={activeBuilder?.title ?? activeId}>
                    {activeBuilder?.title ?? `Task ${activeId}`}
                  </h3>
                  <div className="diffs-meta">
                    {totals !== null && (
                      <>
                        <span>
                          {files.length} {files.length === 1 ? "file" : "files"} changed
                        </span>
                        <span className="diff-add-count">+{totals.added}</span>
                        <span className="diff-del-count">-{totals.deleted}</span>
                      </>
                    )}
                    {diff?.truncated === true && (
                      <Tag tone="warn">
                        <span title="The server clipped this diff to keep the response small.">
                          TRUNCATED
                        </span>
                      </Tag>
                    )}
                    {entry?.fetchedAt !== undefined && (
                      <span className="diffs-updated">updated {formatTime(entry.fetchedAt)}</span>
                    )}
                  </div>
                </div>
                <Button size="sm" onClick={() => setTick((value) => value + 1)} disabled={loading}>
                  Refresh
                </Button>
              </div>

              {failure !== null && diff === undefined ? (
                <EmptyState
                  title="Could not load this diff"
                  body={`The server answered: ${failure}. Use Refresh to try again.`}
                />
              ) : diff === undefined ? (
                <EmptyState
                  title={loading ? "Loading diff" : "No diff loaded"}
                  body="The server is preparing this task's changes."
                />
              ) : files.length === 0 ? (
                <EmptyState
                  title="No file changes yet"
                  body="This task has not changed any files. Changes appear here once the builder commits its work."
                />
              ) : (
                <>
                  {failure !== null && (
                    <p className="diffs-failure">
                      Refresh failed: {failure}. Showing the diff from the last successful load.
                    </p>
                  )}
                  <nav className="diffs-index" aria-label="Files in this diff">
                    {files.map((file, index) => {
                      return (
                        <button
                          key={file.path}
                          type="button"
                          className="diffs-index-item"
                          onClick={() => jumpTo(index)}
                          title={`Jump to ${file.path}`}
                        >
                          <span className="diffs-index-path">{file.path}</span>
                          <span className="diffs-index-bar" aria-hidden="true">
                            <span className="diff-bar-add" style={{ flexGrow: file.additions }} />
                            <span className="diff-bar-del" style={{ flexGrow: file.deletions }} />
                          </span>
                        </button>
                      );
                    })}
                  </nav>

                  <div className="diffs-files">
                    {files.map((file, index) => (
                      <div key={file.path} id={`${anchorBase}-${index}`} className="diffs-anchor">
                        <DiffFile file={file} />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>
    </Panel>
  );
}
