import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { loadRuns } from "./data";
import type { Run, RunStatus } from "./types";
import { Drawer } from "./usage/Drawer";
import { fmtCost, fmtMinutes, fmtTokens } from "./usage/format";
import { Sparkline } from "./usage/Sparkline";
import "./usage.css";

type Load = { kind: "loading" } | { kind: "error" } | { kind: "ready"; runs: Run[] };
type SortKey = "task" | "model" | "status" | "minutes" | "tokens" | "cost";
type Sort = { key: SortKey; dir: "asc" | "desc" } | null;

const COLUMNS: { key: SortKey; label: string; numeric: boolean }[] = [
  { key: "task", label: "Task", numeric: false },
  { key: "model", label: "Model", numeric: false },
  { key: "status", label: "Status", numeric: false },
  { key: "minutes", label: "Minutes", numeric: true },
  { key: "tokens", label: "Tokens", numeric: true },
  { key: "cost", label: "Cost", numeric: true },
];
const STATUSES: RunStatus[] = ["done", "failed", "stopped"];

const totalTokens = (r: Run) => r.tokensIn + r.tokensOut;

function compare(a: Run, b: Run, key: SortKey): number {
  switch (key) {
    case "task":
      return a.task.localeCompare(b.task, "en", { sensitivity: "base" });
    case "model":
      return a.model.localeCompare(b.model, "en", { sensitivity: "base" });
    case "status":
      return a.status.localeCompare(b.status, "en", { sensitivity: "base" });
    case "minutes":
      return a.minutes - b.minutes;
    case "tokens":
      return totalTokens(a) - totalTokens(b);
    case "cost":
      return a.costUsd - b.costUsd;
  }
}

export function UsagePane() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const request = useRef(0);

  const fetchRuns = useCallback(() => {
    const mine = ++request.current;
    setLoad({ kind: "loading" });
    loadRuns().then(
      (runs) => {
        if (mine === request.current) setLoad({ kind: "ready", runs });
      },
      () => {
        if (mine === request.current) setLoad({ kind: "error" });
      },
    );
  }, []);

  useEffect(() => {
    fetchRuns();
    return () => {
      request.current++;
    };
  }, [fetchRuns]);

  return (
    <section className="usage" data-testid="usage-pane" aria-labelledby="usage-heading">
      {load.kind === "loading" && (
        <>
          <PaneHead />
          <div className="usage-notice" role="status" data-testid="usage-loading">
            <span className="usage-spinner" aria-hidden="true" />
            <p className="usage-notice__title">Loading usage data</p>
          </div>
        </>
      )}
      {load.kind === "error" && (
        <>
          <PaneHead />
          <div className="usage-notice usage-notice--error" role="alert" data-testid="usage-error">
            <p className="usage-notice__title">Could not load usage data</p>
            <p className="usage-notice__text">The usage service did not respond. Check your connection and try again.</p>
            <button type="button" className="usage-btn" data-testid="usage-retry" onClick={fetchRuns}>
              Retry
            </button>
          </div>
        </>
      )}
      {load.kind === "ready" && load.runs.length === 0 && (
        <>
          <PaneHead />
          <div className="usage-notice" data-testid="usage-empty">
            <p className="usage-notice__title">No runs yet</p>
            <p className="usage-notice__text">Builder runs appear here after the first delegate finishes.</p>
          </div>
        </>
      )}
      {load.kind === "ready" && load.runs.length > 0 && <Ready runs={load.runs} />}
    </section>
  );
}

function PaneHead({ count }: { count?: string }) {
  return (
    <div className="usage-head">
      <h2 id="usage-heading">Usage</h2>
      {count && (
        <p className="usage-head__count" data-testid="usage-count" aria-live="polite">
          {count}
        </p>
      )}
    </div>
  );
}

function Ready({ runs }: { runs: Run[] }) {
  const [sort, setSort] = useState<Sort>(null);
  const [model, setModel] = useState("");
  const [statuses, setStatuses] = useState<Set<RunStatus>>(new Set());
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  const allModels = useMemo(() => [...new Set(runs.map((r) => r.model))].sort((a, b) => a.localeCompare(b, "en")), [runs]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = runs.filter(
      (r) => (!model || r.model === model) && (statuses.size === 0 || statuses.has(r.status)) && (!q || r.task.toLowerCase().includes(q)),
    );
    if (sort) {
      const sign = sort.dir === "asc" ? 1 : -1;
      list.sort((a, b) => sign * compare(a, b, sort.key) || a.id.localeCompare(b.id));
    }
    return list;
  }, [runs, model, statuses, query, sort]);

  const totals = useMemo(
    () => ({
      minutes: rows.reduce((s, r) => s + r.minutes, 0),
      tokens: rows.reduce((s, r) => s + totalTokens(r), 0),
      cost: rows.reduce((s, r) => s + r.costUsd, 0),
    }),
    [rows],
  );

  const filtered = model !== "" || statuses.size > 0 || query.trim() !== "";
  const tabbableId = rows.some((r) => r.id === activeId) ? activeId : (rows[0]?.id ?? null);
  const openRun = runs.find((r) => r.id === openId) ?? null;

  const toggleSort = (key: SortKey) =>
    setSort((s) => (s && s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));

  const toggleStatus = (s: RunStatus) =>
    setStatuses((prev) => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });

  const clearFilters = () => {
    setModel("");
    setStatuses(new Set());
    setQuery("");
  };

  const focusRow = (id: string) => {
    setActiveId(id);
    rowRefs.current.get(id)?.focus();
  };

  const onRowKey = (e: KeyboardEvent<HTMLTableRowElement>, index: number) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = rows[Math.min(rows.length - 1, Math.max(0, index + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) focusRow(next.id);
    } else if (e.key === "Enter") {
      e.preventDefault();
      setActiveId(rows[index].id);
      setOpenId(rows[index].id);
    }
  };

  const openIdRef = useRef<string | null>(null);
  openIdRef.current = openId;
  const closeDrawer = useCallback(() => {
    const id = openIdRef.current;
    setOpenId(null);
    // The table stays mounted while the drawer is open, so the row is still there.
    queueMicrotask(() => (rowRefs.current.get(id ?? "") ?? [...rowRefs.current.values()][0])?.focus());
  }, []);

  return (
    <>
      <PaneHead count={`${rows.length} of ${runs.length} runs`} />

      {rows.length > 0 && <Sparkline rows={rows} allModels={allModels} />}

      <div className="usage-toolbar">
        <div className="usage-field">
          <label htmlFor="usage-search">Search tasks</label>
          <input
            id="usage-search"
            type="search"
            data-testid="filter-search"
            placeholder="Task title"
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="usage-field">
          <label htmlFor="usage-model">Model</label>
          <select id="usage-model" data-testid="filter-model" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">All models</option>
            {allModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
        <div className="usage-field">
          <span className="usage-field__label" id="usage-status-label">
            Status
          </span>
          <div className="usage-chips" role="group" aria-labelledby="usage-status-label">
            {STATUSES.map((s) => (
              <button
                key={s}
                type="button"
                className="usage-chip"
                data-testid={`chip-${s}`}
                data-status={s}
                aria-pressed={statuses.has(s)}
                onClick={() => toggleStatus(s)}
              >
                <svg className="usage-chip__tick" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2.5 6.5l2.5 2.5 4.5-5.5" />
                </svg>
                {s}
              </button>
            ))}
          </div>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="usage-notice" data-testid="usage-no-match">
          <p className="usage-notice__title">No runs match these filters</p>
          <p className="usage-notice__text">Clear a filter or search for a different task title.</p>
          {filtered && (
            <button type="button" className="usage-btn" data-testid="usage-clear-filters" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="usage-card">
            <table className="usage-table" data-testid="usage-table">
              <caption className="visually-hidden">Builder runs</caption>
              <thead>
                <tr>
                  {COLUMNS.map((c) => (
                    <th
                      key={c.key}
                      scope="col"
                      data-testid={`th-${c.key}`}
                      className={c.numeric ? "num" : undefined}
                      aria-sort={sort?.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
                    >
                      <button type="button" data-testid={`sort-${c.key}`} onClick={() => toggleSort(c.key)}>
                        {c.label}
                        <svg className="usage-sort" width="10" height="12" viewBox="0 0 10 12" aria-hidden="true" fill="currentColor">
                          <path className="usage-sort__up" d="M5 1L9 5H1z" />
                          <path className="usage-sort__down" d="M5 11L1 7h8z" />
                        </svg>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr
                    key={r.id}
                    ref={(el) => {
                      if (el) rowRefs.current.set(r.id, el);
                      else rowRefs.current.delete(r.id);
                    }}
                    data-testid="run-row"
                    data-run-id={r.id}
                    data-open={r.id === openId || undefined}
                    tabIndex={r.id === tabbableId ? 0 : -1}
                    onFocus={() => setActiveId(r.id)}
                    onKeyDown={(e) => onRowKey(e, i)}
                    onClick={() => {
                      setActiveId(r.id);
                      setOpenId(r.id);
                    }}
                  >
                    <td data-testid="cell-task" className="usage-task" title={r.task}>
                      {r.task}
                    </td>
                    <td data-testid="cell-model" className="usage-model">
                      {r.model}
                    </td>
                    <td data-testid="cell-status">
                      <span className="usage-status" data-status={r.status}>
                        <i aria-hidden="true" />
                        {r.status}
                      </span>
                    </td>
                    <td data-testid="cell-minutes" className="num">
                      {fmtMinutes(r.minutes)}
                    </td>
                    <td data-testid="cell-tokens" className="num">
                      {fmtTokens(totalTokens(r))}
                    </td>
                    <td data-testid="cell-cost" className="num">
                      {fmtCost(r.costUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr data-testid="totals-row">
                  <th scope="row" colSpan={3} data-testid="totals-count">
                    {rows.length} runs
                  </th>
                  <td data-testid="totals-minutes" className="num">
                    {fmtMinutes(totals.minutes)}
                  </td>
                  <td data-testid="totals-tokens" className="num">
                    {fmtTokens(totals.tokens)}
                  </td>
                  <td data-testid="totals-cost" className="num">
                    {fmtCost(totals.cost)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="usage-hint">Up and Down arrows move between rows. Enter opens the run details.</p>
        </>
      )}

      {openRun && <Drawer run={openRun} onClose={closeDrawer} />}
    </>
  );
}
