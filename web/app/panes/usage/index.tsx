// Usage pane: today's tokens and cost, subscription windows, a sortable
// builder table and a per-project roll-up. Everything comes from the store's
// snapshot.usage and the builders and opus lists beside it.
import { useState } from "react";
import type { OpusState, Project, ProjectKey, RateWindow, Snapshot, Tokens } from "../../../shared/types.ts";
import { useStore } from "../../store.ts";
import { useRoute } from "../../router.ts";
import { Panel } from "../../ui/Panel.tsx";
import { Stat } from "../../ui/Stat.tsx";
import { Meter } from "../../ui/Meter.tsx";
import { Button } from "../../ui/Button.tsx";
import { Tag } from "../../ui/Tag.tsx";
import type { TagTone } from "../../ui/Tag.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import {
  formatDuration,
  formatPercent,
  formatRate,
  formatTokens,
  formatUsd,
} from "./format.ts";
import { builderRows, builderTotals, defaultSortDir, sortBuilderRows } from "./table.ts";
import type { BuilderRow, BuilderSortKey, SortDir } from "./table.ts";
import "./usage.css";

const ZERO_TOKENS: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

interface Column {
  key: BuilderSortKey;
  label: string;
  numeric: boolean;
}

const COLUMNS: readonly Column[] = [
  { key: "id", label: "id", numeric: false },
  { key: "title", label: "title", numeric: false },
  { key: "state", label: "state", numeric: false },
  { key: "input", label: "input", numeric: true },
  { key: "output", label: "output", numeric: true },
  { key: "cacheRead", label: "cache read", numeric: true },
  { key: "cost", label: "cost", numeric: true },
  { key: "avg", label: "avg tok/s", numeric: true },
  { key: "recent", label: "recent tok/s", numeric: true },
  { key: "modelTime", label: "model time", numeric: true },
];

const STATE_TONES: Record<string, TagTone> = {
  running: "accent",
  starting: "info",
  queued: "neutral",
  done: "ok",
  merged: "ok",
  stopped: "warn",
  discarded: "neutral",
  failed: "err",
};

function fullTokens(value: number): string {
  return value.toLocaleString("en-US");
}

function fullUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function pickRateLimit(opus: OpusState[]): { fiveHour?: RateWindow; sevenDay?: RateWindow } | null {
  for (const state of opus) {
    const limit = state.rateLimit;
    if (limit === undefined) continue;
    if (limit.fiveHour !== undefined || limit.sevenDay !== undefined) return limit;
  }
  return null;
}

function windowTone(window: RateWindow): "accent" | "warn" | "err" {
  if (window.utilization >= 0.95) return "err";
  if (window.utilization >= 0.85) return "warn";
  return "accent";
}

interface WindowProps {
  name: string;
  window: RateWindow;
  now: number;
}

function UsageWindow({ name, window, now }: WindowProps) {
  const left = window.resetsAt - now;
  const resets = left > 0 ? `resets in ${formatDuration(left)}` : "reset due";
  return (
    <div className="usage-window">
      <div className="usage-window-head">
        <span className="usage-window-name">{name}</span>
        <span className="usage-window-pct">{formatPercent(window.utilization)}</span>
      </div>
      <Meter
        value={window.utilization}
        tone={windowTone(window)}
        label={`${name} utilization`}
      />
      <span className="usage-window-reset" title={new Date(window.resetsAt).toLocaleString()}>
        {resets}
      </span>
    </div>
  );
}

interface ProjectRow {
  key: ProjectKey;
  name: string | null;
  root: string | null;
  builderCost: number;
  builderTokens: Tokens;
  opusTokens: Tokens;
  opusCost: number;
}

function projectUsageRows(snapshot: Snapshot): ProjectRow[] {
  const byProjectBuilders = snapshot.usage.builders.byProject;
  const byProjectOpus = snapshot.usage.opus.byProject;
  const keys = new Set<ProjectKey>([
    ...Object.keys(byProjectBuilders),
    ...Object.keys(byProjectOpus),
  ]);

  const rows: ProjectRow[] = [];
  for (const key of keys) {
    const project: Project | undefined = snapshot.projects.find((candidate) => candidate.key === key);
    const builder = byProjectBuilders[key];
    const opus = byProjectOpus[key];
    rows.push({
      key,
      name: project?.name ?? null,
      root: project?.root ?? null,
      builderCost: builder?.costUsd ?? 0,
      builderTokens: builder?.tokens ?? ZERO_TOKENS,
      opusTokens: opus?.tokens ?? ZERO_TOKENS,
      opusCost: opus?.costUsd ?? 0,
    });
  }
  return rows.sort((a, b) => b.builderCost + b.opusCost - (a.builderCost + a.opusCost));
}

export function UsagePane() {
  const snapshot = useStore((state) => state.snapshot);
  const route = useRoute();
  const [allProjects, setAllProjects] = useState(false);
  const [sortKey, setSortKey] = useState<BuilderSortKey>("cost");
  const [sortDir, setSortDir] = useState<SortDir>("desc");

  if (snapshot === null) {
    return (
      <Panel title="Usage">
        <EmptyState
          title="No snapshot yet"
          body="Token rates, cost and subscription windows appear here once the dashboard server sends its first snapshot."
        />
      </Panel>
    );
  }

  const routeProject = route.kind === "pane" ? route.project : null;
  const activeProject =
    snapshot.projects.find((project) => project.key === routeProject) ?? snapshot.projects[0];
  const activeKey = activeProject?.key ?? null;
  const projectName = activeProject?.name ?? "this project";

  const now = snapshot.at;
  const usage = snapshot.usage;
  const builders = allProjects
    ? snapshot.builders
    : snapshot.builders.filter((builder) => builder.project === activeKey);
  const rows = sortBuilderRows(builderRows(builders, now), sortKey, sortDir);
  const totals = builderTotals(rows);
  const runningBuilders = snapshot.builders.filter((builder) => builder.state === "running").length;
  const rateLimit = pickRateLimit(snapshot.opus);
  const projects = projectUsageRows(snapshot);

  const onSort = (key: BuilderSortKey) => {
    if (key === sortKey) {
      setSortDir(sortDir === "asc" ? "desc" : "asc");
      return;
    }
    setSortKey(key);
    setSortDir(defaultSortDir(key));
  };

  return (
    <>
      <Panel title="Usage" className="usage-panel">
        <div className="usage-stats">
          <Stat
            label="Builder cost today"
            value={
              <span title={fullUsd(usage.builders.today.costUsd)}>
                {formatUsd(usage.builders.today.costUsd)}
              </span>
            }
            sub={`${runningBuilders} running now`}
          />
          <Stat
            label="Builder tokens today"
            value={
              <span
                title={`${fullTokens(usage.builders.today.tokens.input)} in / ${fullTokens(
                  usage.builders.today.tokens.output,
                )} out`}
              >
                {formatTokens(usage.builders.today.tokens.input)} /{" "}
                {formatTokens(usage.builders.today.tokens.output)}
              </span>
            }
            sub="in / out"
          />
          <Stat
            label="Aggregate speed now"
            value={
              <span title={`${usage.builders.aggregateTokPerSec.toFixed(2)} tok/s`}>
                {formatRate(usage.builders.aggregateTokPerSec)}
              </span>
            }
            unit="tok/s"
            sub="all running builders"
          />
          <Stat
            label="Builder avg speed today"
            value={
              <span title={`${usage.builders.avgTokPerSec === null ? "-" : usage.builders.avgTokPerSec.toFixed(2)} tok/s`}>
                {formatRate(usage.builders.avgTokPerSec)}
              </span>
            }
            unit="tok/s"
            sub="output over model time"
          />
          <Stat
            label="Opus tokens today"
            value={
              <span
                title={`${fullTokens(usage.opus.today.tokens.input)} in / ${fullTokens(
                  usage.opus.today.tokens.output,
                )} out / ${fullTokens(usage.opus.today.tokens.cacheRead)} cache read`}
              >
                {formatTokens(usage.opus.today.tokens.input)} /{" "}
                {formatTokens(usage.opus.today.tokens.output)}
              </span>
            }
            sub={`in / out · cache read ${formatTokens(usage.opus.today.tokens.cacheRead)}`}
          />
          <Stat
            label="Opus API-equivalent cost today"
            value={
              <span title={fullUsd(usage.opus.today.costUsd)}>
                {formatUsd(usage.opus.today.costUsd)}
              </span>
            }
            sub="Estimate. Opus runs on your Claude subscription."
          />
          <Stat
            label="Opus avg speed"
            value={
              <span title={`${usage.opus.avgTokPerSec === null ? "-" : usage.opus.avgTokPerSec.toFixed(2)} tok/s`}>
                {formatRate(usage.opus.avgTokPerSec)}
              </span>
            }
            unit="tok/s"
            sub="output over model time"
          />
        </div>

        <p className="usage-month">
          <span className="usage-month-label">Month to date</span>
          <span className="usage-month-sep" aria-hidden="true">
            ·
          </span>
          <span>builders</span>
          <span className="usage-month-strong" title={fullUsd(usage.builders.month.costUsd)}>
            {formatUsd(usage.builders.month.costUsd)}
          </span>
          <span>
            {formatTokens(usage.builders.month.tokens.input)} in /{" "}
            {formatTokens(usage.builders.month.tokens.output)} out
          </span>
          <span>cache read {formatTokens(usage.builders.month.tokens.cacheRead)}</span>
          <span className="usage-month-sep" aria-hidden="true">
            ·
          </span>
          <span>Opus</span>
          <span className="usage-month-strong" title={fullUsd(usage.opus.month.costUsd)}>
            {formatUsd(usage.opus.month.costUsd)}
          </span>
          <span>estimate</span>
          <span>
            {formatTokens(usage.opus.month.tokens.input)} in /{" "}
            {formatTokens(usage.opus.month.tokens.output)} out
          </span>
        </p>
      </Panel>

      <Panel title="Subscription windows" className="usage-panel">
        {rateLimit === null ? (
          <p className="usage-muted">Shown once Opus has run in this dashboard.</p>
        ) : (
          <div className="usage-windows">
            {rateLimit.fiveHour !== undefined && (
              <UsageWindow name="5-hour window" window={rateLimit.fiveHour} now={now} />
            )}
            {rateLimit.sevenDay !== undefined && (
              <UsageWindow name="7-day window" window={rateLimit.sevenDay} now={now} />
            )}
          </div>
        )}
      </Panel>

      <Panel
        title="Builders"
        count={rows.length}
        className="usage-panel"
        right={
          <div className="usage-scope" role="group" aria-label="Builder table scope">
            <Button
              size="sm"
              aria-pressed={!allProjects}
              onClick={() => setAllProjects(false)}
              disabled={activeKey === null}
            >
              {activeKey === null ? "This project" : projectName}
            </Button>
            <Button size="sm" aria-pressed={allProjects} onClick={() => setAllProjects(true)}>
              All projects
            </Button>
          </div>
        }
      >
        <div className="usage-table-wrap">
          <table className="usage-table usage-builders">
            <colgroup>
              <col className="usage-col-id" />
              <col />
              <col className="usage-col-state" />
              <col className="usage-col-num" />
              <col className="usage-col-num" />
              <col className="usage-col-cache" />
              <col className="usage-col-num" />
              <col className="usage-col-rate" />
              <col className="usage-col-rate" />
              <col className="usage-col-time" />
            </colgroup>
            <thead>
              <tr>
                {COLUMNS.map((column) => {
                  const active = column.key === sortKey;
                  const ariaSort = active ? (sortDir === "asc" ? "ascending" : "descending") : "none";
                  return (
                    <th
                      key={column.key}
                      scope="col"
                      aria-sort={ariaSort}
                      className={column.numeric ? "is-num" : undefined}
                    >
                      <button
                        type="button"
                        className="usage-sort"
                        onClick={() => onSort(column.key)}
                        aria-label={`Sort by ${column.label}`}
                      >
                        {column.label}
                        {active && (
                          <span className="usage-sort-arrow" aria-hidden="true">
                            {sortDir === "asc" ? "↑" : "↓"}
                          </span>
                        )}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td className="usage-table-empty" colSpan={COLUMNS.length}>
                    No builders {allProjects ? "in any project" : `in ${projectName}`} yet. Tasks
                    appear here as soon as Opus starts one.
                  </td>
                </tr>
              ) : (
                rows.map((row) => <BuilderTableRow key={row.builder.id} row={row} />)
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot>
                <tr>
                  <th scope="row" className="usage-total-label" colSpan={3}>
                    Totals
                  </th>
                  <td className="is-num" title={`${fullTokens(totals.input)} input tokens`}>
                    {formatTokens(totals.input)}
                  </td>
                  <td className="is-num" title={`${fullTokens(totals.output)} output tokens`}>
                    {formatTokens(totals.output)}
                  </td>
                  <td className="is-num" title={`${fullTokens(totals.cacheRead)} cache read tokens`}>
                    {formatTokens(totals.cacheRead)}
                  </td>
                  <td className="is-num" title={fullUsd(totals.costUsd)}>
                    {formatUsd(totals.costUsd)}
                  </td>
                  <td className="is-num" title={`${formatRate(totals.avgTokPerSec)} tok/s`}>
                    {formatRate(totals.avgTokPerSec)}
                  </td>
                  <td className="is-num" title={`${formatRate(totals.recentTokPerSec)} tok/s`}>
                    {formatRate(totals.recentTokPerSec)}
                  </td>
                  <td className="is-num" title={`${totals.modelTimeMs} ms`}>
                    {formatDuration(totals.modelTimeMs)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </Panel>

      <Panel title="By project" count={projects.length} className="usage-panel">
        <div className="usage-table-wrap">
          <table className="usage-table usage-projects">
            <colgroup>
              <col />
              <col className="usage-col-num" />
              <col className="usage-col-cache" />
              <col className="usage-col-cache" />
              <col className="usage-col-num" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">
                  <span className="usage-head-label">project</span>
                </th>
                <th scope="col" className="is-num">
                  <span className="usage-head-label">builder cost</span>
                </th>
                <th scope="col" className="is-num">
                  <span className="usage-head-label">builder tokens</span>
                </th>
                <th scope="col" className="is-num">
                  <span className="usage-head-label">Opus tokens</span>
                </th>
                <th scope="col" className="is-num">
                  <span className="usage-head-label">Opus estimate</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {projects.length === 0 ? (
                <tr>
                  <td className="usage-table-empty" colSpan={5}>
                    No usage recorded yet. A project appears here once its builders or Opus
                    sessions report tokens.
                  </td>
                </tr>
              ) : (
                projects.map((project) => (
                  <tr key={project.key}>
                    <td className="usage-cell-title" title={project.root ?? project.key}>
                      {project.name ?? <span className="usage-muted-inline">{project.key}</span>}
                    </td>
                    <td className="is-num" title={fullUsd(project.builderCost)}>
                      {formatUsd(project.builderCost)}
                    </td>
                    <td
                      className="is-num"
                      title={`${fullTokens(project.builderTokens.input)} in / ${fullTokens(
                        project.builderTokens.output,
                      )} out`}
                    >
                      {formatTokens(project.builderTokens.input)} /{" "}
                      {formatTokens(project.builderTokens.output)}
                    </td>
                    <td
                      className="is-num"
                      title={`${fullTokens(project.opusTokens.input)} in / ${fullTokens(
                        project.opusTokens.output,
                      )} out`}
                    >
                      {formatTokens(project.opusTokens.input)} /{" "}
                      {formatTokens(project.opusTokens.output)}
                    </td>
                    <td className="is-num" title={fullUsd(project.opusCost)}>
                      {formatUsd(project.opusCost)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}

function BuilderTableRow({ row }: { row: BuilderRow }) {
  const { builder } = row;
  return (
    <tr>
      <td className="usage-cell-id">{builder.id}</td>
      <td className="usage-cell-title" title={builder.title}>
        {builder.title}
      </td>
      <td>
        <Tag tone={STATE_TONES[builder.state] ?? "neutral"}>{builder.state}</Tag>
      </td>
      <td className="is-num" title={`${fullTokens(row.input)} input tokens`}>
        {formatTokens(row.input)}
      </td>
      <td className="is-num" title={`${fullTokens(row.output)} output tokens`}>
        {formatTokens(row.output)}
      </td>
      <td className="is-num" title={`${fullTokens(row.cacheRead)} cache read tokens`}>
        {formatTokens(row.cacheRead)}
      </td>
      <td className="is-num" title={fullUsd(row.costUsd)}>
        {formatUsd(row.costUsd)}
      </td>
      <td className="is-num" title={`${formatRate(row.avgTokPerSec)} tok/s average`}>
        {formatRate(row.avgTokPerSec)}
      </td>
      <td className="is-num" title={`${formatRate(row.recentTokPerSec)} tok/s in the last minute`}>
        {formatRate(row.recentTokPerSec)}
      </td>
      <td className="is-num" title={`${row.modelTimeMs} ms of model time`}>
        {formatDuration(row.modelTimeMs)}
      </td>
    </tr>
  );
}
