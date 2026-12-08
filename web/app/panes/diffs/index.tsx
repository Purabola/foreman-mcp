import { useEffect, useId, useMemo, useState } from "react";
import type { ActionStatus, Builder, TaskDiff, TaskState } from "../../../shared/types.ts";
import { getTaskDiff } from "../../api.ts";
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
import "./diffs.css";

const REFRESH_MS = 10_000;

/** The task states this pane lists, in the order the dot maps them. */
const LISTED_STATES: readonly TaskState[] = ["running", "done", "stopped", "merged"];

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
  /** Bumped by Refresh; a response for an older tick never overwrites a newer one. */
  tick: number;
  state: "loading" | "ok" | "error";
  diff?: TaskDiff;
  message?: string;
  fetchedAt?: number;
}

interface Totals {
  additions: number;
  deletions: number;
}

function isSampleMode(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("sample");
}

/**
 * The selected task comes from ?task=<id>, the link shape other panes use.
 * A ?task inside the hash is accepted too, because a link built from a hash
 * route can put the query after the "#".
 */
function taskFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const direct = new URLSearchParams(window.location.search).get("task");
  if (direct !== null && direct.length > 0) return direct;
  const hash = window.location.hash;
  const question = hash.indexOf("?");
  if (question !== -1) {
    const fromHash = new URLSearchParams(hash.slice(question + 1)).get("task");
    if (fromHash !== null && fromHash.length > 0) return fromHash;
  }
  return null;
}

function writeTaskToUrl(id: string): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.set("task", id);
  window.history.replaceState(null, "", url.toString());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function totalsOf(diff: TaskDiff): Totals {
  let additions = 0;
  let deletions = 0;
  for (const file of diff.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { additions, deletions };
}

function formatTime(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function seedEntries(ids: string[]): Record<string, DiffEntry> {
  const seeded: Record<string, DiffEntry> = {};
  for (const id of ids) {
    const diff = sampleTaskDiffs[id];
    if (diff !== undefined) seeded[id] = { tick: 0, state: "ok", diff, fetchedAt: Date.now() };
  }
  return seeded;
}

/**
 * Loads a TaskDiff per task id. The first load of every listed task feeds the
 * "+A -D" totals in the task list; `tick` refetches the selected task, which is
 * what Refresh and the running-task timer do.
 */
function useTaskDiffs(
  ids: string[],
  idsKey: string,
  selectedId: string | null,
  tick: number,
  sample: boolean,
): Record<string, DiffEntry> {
  const [entries, setEntries] = useState<Record<string, DiffEntry>>(() =>
    sample ? seedEntries(ids) : {},
  );

  useEffect(() => {
    if (sample) return;
    const jobs = ids
      .map((id) => ({ id, tick: id === selectedId ? tick : 0 }))
      .filter((job) => {
        const current = entries[job.id];
        return current === undefined || current.tick < job.tick;
      });
    if (jobs.length === 0) return;

    setEntries((previous) => {
      const next = { ...previous };
      for (const job of jobs) {
        // Keep the last good diff visible while a refresh is in flight.
        const last = previous[job.id];
        next[job.id] = {
          tick: job.tick,
          state: "loading",
          ...(last?.diff === undefined ? {} : { diff: last.diff }),
          ...(last?.fetchedAt === undefined ? {} : { fetchedAt: last.fetchedAt }),
        };
      }
      return next;
    });

    for (const job of jobs) {
      const accept = (update: Omit<DiffEntry, "tick">) => {
        setEntries((previous) => {
          const current = previous[job.id];
          if (current !== undefined && current.tick > job.tick) return previous;
          return { ...previous, [job.id]: { tick: job.tick, ...update } };
        });
      };
      void getTaskDiff(job.id).then(
        (diff) => accept({ state: "ok", diff, fetchedAt: Date.now() }),
        (error: unknown) => accept({ state: "error", message: errorMessage(error) }),
      );
    }
    // entries is read once per tick change; adding it would refetch on every response.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, selectedId, tick, sample]);

  return entries;
}

function TaskRow({
  builder,
  selected,
  totals,
  onSelect,
}: {
  builder: Builder;
  selected: boolean;
  totals: Totals | null;
  onSelect: (id: string) => void;
}) {
  const dot = DOT_STATUS[builder.state] ?? "ok";
  return (
    <li>
      <button
        type="button"
        className="diffs-task"
        aria-current={selected ? "true" : undefined}
        title={builder.title}
        onClick={() => onSelect(builder.id)}
      >
        <span className="diffs-task-top">
          <StatusDot status={dot} label={builder.state} />
          <Tag tone={STATE_TAG[builder.state] ?? "neutral"}>{builder.state}</Tag>
          <span className="diffs-task-id">{builder.id}</span>
          {totals !== null && (
            <span className="diffs-task-counts">
              <span className="diff-add-count">+{totals.additions}</span>
              <span className="diff-del-count">-{totals.deletions}</span>
            </span>
          )}
        </span>
        <span className="diffs-task-title">{builder.title}</span>
      </button>
    </li>
  );
}

export function DiffsPane() {
  const snapshot = useStore((state) => state.snapshot);
  const route = useRoute();
  const sample = isSampleMode();
  const anchorBase = useId();

  const [selectedId, setSelectedId] = useState<string | null>(() => taskFromUrl());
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
  const tasks = useMemo(() => {
    if (builders === undefined) return [];
    return builders
      .filter((builder) => builder.project === activeKey && LISTED_STATES.includes(builder.state))
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [builders, activeKey]);

  const fallbackId = useMemo(() => {
    const done = tasks.find((task) => task.state === "done");
    if (done !== undefined) return done.id;
    const running = tasks.find((task) => task.state === "running");
    return running?.id ?? tasks[0]?.id ?? null;
  }, [tasks]);

  const activeId = selectedId ?? fallbackId;

  const ids = useMemo(() => {
    const list = tasks.map((task) => task.id);
    if (activeId !== null && !list.includes(activeId)) list.push(activeId);
    return list;
  }, [tasks, activeId]);
  const idsKey = ids.join(",");

  const entries = useTaskDiffs(ids, idsKey, activeId, tick, sample);
  const entry = activeId === null ? undefined : entries[activeId];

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

  useEffect(() => {
    const sync = () => setSelectedId(taskFromUrl());
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  const select = (id: string) => {
    setSelectedId(id);
    writeTaskToUrl(id);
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
              {tasks.map((task) => {
                const taskEntry = entries[task.id];
                const taskDiff = taskEntry?.diff;
                return (
                  <TaskRow
                    key={task.id}
                    builder={task}
                    selected={task.id === activeId}
                    totals={taskDiff === undefined ? null : totalsOf(taskDiff)}
                    onSelect={select}
                  />
                );
              })}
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
                        <span className="diff-add-count">+{totals.additions}</span>
                        <span className="diff-del-count">-{totals.deletions}</span>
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
