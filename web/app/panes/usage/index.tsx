// Usage pane: the OpenCode Go subscription first (it is what the builders
// actually spend), then the Claude subscription windows, the local service
// state, today's figures, the API-equivalent estimates behind a fold, and the
// builder and per-project tables. Everything comes from snapshot.usage,
// snapshot.services and the builders and opus lists beside them.
import { useState } from "react";
import type {
  GoWindow,
  OpusState,
  Project,
  ProjectKey,
  RateWindow,
  ServicesState,
  Snapshot,
  Tokens,
} from "../../../shared/types.ts";
import { useStore } from "../../store.ts";
import { useRoute } from "../../router.ts";
import { Panel } from "../../ui/Panel.tsx";
import { Stat } from "../../ui/Stat.tsx";
import { Meter } from "../../ui/Meter.tsx";
import type { MeterTone } from "../../ui/Meter.tsx";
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
import { apiPriceNote, builderRows, builderTotals, defaultSortDir, sortBuilderRows } from "./table.ts";
import type { BuilderRow, BuilderSortKey, SortDir } from "./table.ts";
import { BuilderRouter } from "./BuilderRouter.tsx";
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
  { key: "apiCost", label: "api cost ≈", numeric: true },
  { key: "avg", label: "avg gen tok/s", numeric: true },
  { key: "recent", label: "recent gen tok/s", numeric: true },
  { key: "modelTime", label: "elapsed", numeric: true },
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

const SERVICE_TONES: Record<ServicesState["opencode"]["state"], TagTone> = {
  running: "ok",
  starting: "info",
  stopped: "neutral",
  unknown: "neutral",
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

/** ok below 60%, warn 60-89%, err from 90% or when the window is limited. */
export function goTone(window: GoWindow): MeterTone {
  if (window.limited || window.percent >= 90) return "err";
  if (window.percent >= 60) return "warn";
  return "ok";
}

function resetLabel(resetsAt: number, now: number): string {
  const left = resetsAt - now;
  return left > 0 ? `resets in ${formatDuration(left)}` : "reset due";
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** 14:20 in the reader's time zone. */
function formatClock(at: number): string {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

interface WindowProps {
  name: string;
  window: RateWindow;
  now: number;
}

function UsageWindow({ name, window, now }: WindowProps) {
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
        {resetLabel(window.resetsAt, now)}
      </span>
    </div>
  );
}

interface GoWindowProps {
  name: string;
  window: GoWindow;
  now: number;
}

/** One OpenCode Go window: percent, bar, reset time and a LIMITED tag. */
function GoUsageWindow({ name, window, now }: GoWindowProps) {
  return (
    <div className="usage-window">
      <div className="usage-window-head">
        <span className="usage-window-name">{name}</span>
        <span className="usage-window-pct">{formatPercent(window.percent / 100)}</span>
        {window.limited && <Tag tone="err">LIMITED</Tag>}
      </div>
      <Meter
        value={window.percent / 100}
        tone={goTone(window)}
        label={`${name} OpenCode Go usage`}
      />
      <span className="usage-window-reset" title={new Date(window.resetsAt).toLocaleString()}>
        {resetLabel(window.resetsAt, now)}
      </span>
    </div>
  );
}

function ServicesLine({ services }: { services: ServicesState }) {
  const opencode = services.opencode;
  const idleMinutes = formatDuration(services.idleMinutes * 60_000);

  return (
    <p className="usage-services">
      <span className="usage-services-label">OpenCode service</span>
      <Tag tone={SERVICE_TONES[opencode.state]}>{opencode.state}</Tag>
      <span className="usage-sep" aria-hidden="true">
        ·
      </span>
      <span>{opencode.startedByForeman ? "started by foreman" : "started outside foreman"}</span>
      {opencode.stopsAt !== null && (
        <>
          <span className="usage-sep" aria-hidden="true">
            ·
          </span>
          <span title={new Date(opencode.stopsAt).toLocaleString()}>
            stops at {formatClock(opencode.stopsAt)} if still idle
          </span>
        </>
      )}
      {opencode.stopsAt === null && opencode.state === "running" && (
        <>
          <span className="usage-sep" aria-hidden="true">
            ·
          </span>
          <span>no stop scheduled</span>
        </>
      )}
      <span className="usage-sep" aria-hidden="true">
        ·
      </span>
      <span title={`${services.idleMinutes} minutes`}>idle timeout {idleMinutes}</span>
    </p>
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

function tokenPair(tokens: Tokens): string {
  return `${formatTokens(tokens.input)} / ${formatTokens(tokens.output)}`;
}

function tokenPairTitle(tokens: Tokens): string {
  return `${fullTokens(tokens.input)} in / ${fullTokens(tokens.output)} out`;
}

export function UsagePane() {
  const snapshot = useStore((state) => state.snapshot);
  const route = useRoute();
  const [allProjects, setAllProjects] = useState(false);
  const [sortKey, setSortKey] = useState<BuilderSortKey>("cost");
  const [sortDir, setSortDir] = useState<SortDir>("desc");

  if (snapshot === null) {
    return (
      <div className="usage-pane" role="region" aria-label="Usage">
        <Panel title="Usage">
          <EmptyState
            title="No snapshot yet"
            body="Token rates, cost and subscription windows appear here once the dashboard server sends its first snapshot."
          />
        </Panel>
      </div>
    );
  }

  const routeProject = route.kind === "pane" ? route.project : null;
  const activeProject =
    snapshot.projects.find((project) => project.key === routeProject) ?? snapshot.projects[0];
  const activeKey = activeProject?.key ?? null;
  const projectName = activeProject?.name ?? "this project";

  const now = snapshot.at;
  const usage = snapshot.usage;
  const go = usage.opencodeGo;
  const builders = allProjects
    ? snapshot.builders
    : snapshot.builders.filter((builder) => builder.project === activeKey);
  const rows = sortBuilderRows(builderRows(builders, now), sortKey, sortDir);
  const totals = builderTotals(rows);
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
    <div className="usage-pane" role="region" aria-label="Usage">
      <BuilderRouter />

      <Panel title="OpenCode Go">
        {go === null ? (
          <p className="usage-muted">
            Shown when the OpenCode service is running and signed in to OpenCode Go.
          </p>
        ) : (
          <div className="usage-go">
            <div className="usage-windows usage-go-windows">
              <GoUsageWindow name="5-hour rolling" window={go.rolling} now={now} />
              <GoUsageWindow name="Weekly" window={go.weekly} now={now} />
              <GoUsageWindow name="Monthly" window={go.monthly} now={now} />
            </div>
            <div className="usage-go-foot">
              {go.usageURL !== null && (
                <a
                  className="usage-link"
                  href={go.usageURL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open OpenCode usage page
                </a>
              )}
              <span className="usage-go-fetched" title={new Date(go.fetchedAt).toLocaleString()}>
                fetched {formatDuration(now - go.fetchedAt)} ago
              </span>
            </div>
          </div>
        )}
      </Panel>

      <Panel title="Claude subscription" className="usage-panel">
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

      <Panel title="Services" className="usage-panel">
        <ServicesLine services={snapshot.services} />
      </Panel>

      <Panel title="Today" className="usage-panel">
        <div className="usage-stats">
          <Stat
            label="Builder tokens today"
            value={
              <span title={tokenPairTitle(usage.builders.today.tokens)}>
                {tokenPair(usage.builders.today.tokens)}
              </span>
            }
            sub="in / out"
          />
          <Stat
            label="Aggregate speed now"
            value={
              <span
                title={`${usage.builders.aggregateTokPerSec.toFixed(
                  2,
                )} tok/s combined generation speed of running builders`}
              >
                {formatRate(usage.builders.aggregateTokPerSec)}
              </span>
            }
            unit="tok/s"
            sub="combined generation speed of running builders"
          />
          <Stat
            label="Builder avg speed today"
            value={
              <span
                title={`${
                  usage.builders.avgTokPerSec === null
                    ? "-"
                    : usage.builders.avgTokPerSec.toFixed(2)
                } tok/s generation speed of today's builder calls (excludes prompt reading, tool time and waits)`}
              >
                {formatRate(usage.builders.avgTokPerSec)}
              </span>
            }
            unit="tok/s"
            sub="output over generation time"
          />
          <Stat
            label="Opus tokens today"
            value={
              <span
                title={`${fullTokens(usage.opus.today.tokens.input)} in / ${fullTokens(
                  usage.opus.today.tokens.output,
                )} out / ${fullTokens(usage.opus.today.tokens.cacheRead)} cache read`}
              >
                {tokenPair(usage.opus.today.tokens)}
              </span>
            }
            sub={`in / out · cache read ${formatTokens(usage.opus.today.tokens.cacheRead)}`}
          />
          <Stat
            label="Opus avg speed"
            value={
              <span
                title={`${
                  usage.opus.avgTokPerSec === null ? "-" : usage.opus.avgTokPerSec.toFixed(2)
                } tok/s generation speed of Opus calls (excludes prompt reading, tool time and waits)`}
              >
                {formatRate(usage.opus.avgTokPerSec)}
              </span>
            }
            unit="tok/s"
            sub="output over generation time"
          />
        </div>
      </Panel>

      <details className="usage-estimates">
        <summary className="usage-estimates-summary">API-equivalent estimates</summary>
        <div className="usage-estimates-body">
          <p className="usage-estimates-note">
            Opus runs on your Claude subscription and the builders run on OpenCode Go. These
            figures are what the same work would cost at API rates; nobody is billed for them.
            Builder cost stays in the builders table below.
          </p>
          <div className="usage-stats usage-stats-estimates">
            <Stat
              label="Builder cost today"
              value={<span title={fullUsd(usage.builders.today.costUsd)}>
                {formatUsd(usage.builders.today.costUsd)}
              </span>}
              unit={apiTile(usage.builders.today.costUsd, usage.builders.today.apiCostUsd)}
              sub={tokenPair(usage.builders.today.tokens)}
            />
            <Stat
              label="Builder cost month to date"
              value={<span title={fullUsd(usage.builders.month.costUsd)}>
                {formatUsd(usage.builders.month.costUsd)}
              </span>}
              unit={apiTile(usage.builders.month.costUsd, usage.builders.month.apiCostUsd)}
              sub={tokenPair(usage.builders.month.tokens)}
            />
            <Stat
              label="Opus API-equivalent today"
              value={<span title={fullUsd(usage.opus.today.costUsd)}>
                {formatUsd(usage.opus.today.costUsd)}
              </span>}
              sub={tokenPair(usage.opus.today.tokens)}
            />
            <Stat
              label="Opus API-equivalent month to date"
              value={<span title={fullUsd(usage.opus.month.costUsd)}>
                {formatUsd(usage.opus.month.costUsd)}
              </span>}
              sub={tokenPair(usage.opus.month.tokens)}
            />
          </div>
        </div>
      </details>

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
              <col className="usage-col-api" />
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
                  <ApiCostCell usd={totals.apiCostUsd} />
                  <td
                    className="is-num"
                    title={`${formatRate(totals.avgTokPerSec)} tok/s generation speed (excludes prompt reading, tool time and waits)`}
                  >
                    {formatRate(totals.avgTokPerSec)}
                  </td>
                  <td
                    className="is-num"
                    title={`${formatRate(
                      totals.recentTokPerSec,
                    )} tok/s generation speed, calls finished in the last minute (excludes prompt reading, tool time and waits)`}
                  >
                    {formatRate(totals.recentTokPerSec)}
                  </td>
                  <td className="is-num" title={`${totals.modelTimeMs} ms from start to last activity`}>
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
                    <td className="is-num" title={tokenPairTitle(project.builderTokens)}>
                      {tokenPair(project.builderTokens)}
                    </td>
                    <td className="is-num" title={tokenPairTitle(project.opusTokens)}>
                      {tokenPair(project.opusTokens)}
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
    </div>
  );
}

/** "≈ $0.213": the tokens at DeepSeek API prices. The header names the unit. */
function ApiCostCell({ usd }: { usd: number | null }) {
  return (
    <td
      className="is-num usage-api-cost"
      title={
        usd === null
          ? "no API-price estimate"
          : `${fullUsd(usd)} at DeepSeek API prices (off-peak; peak hours cost 2x)`
      }
    >
      {usd === null ? "-" : `≈ ${formatUsd(usd)}`}
    </td>
  );
}

/** The "≈ $X at API prices" tail of a cost tile, empty when the real cost covers it. */
function apiTile(realUsd: number, apiUsd: number | undefined): string | undefined {
  const note = apiPriceNote(realUsd, apiUsd);
  return note === null ? undefined : `≈ ${formatUsd(note)} at API prices`;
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
      <ApiCostCell usd={row.apiCostUsd} />
      <td
        className="is-num"
        title={`${formatRate(
          row.avgTokPerSec,
        )} tok/s generation speed (excludes prompt reading, tool time and waits)`}
      >
        {formatRate(row.avgTokPerSec)}
      </td>
      <td
        className="is-num"
        title={`${formatRate(
          row.recentTokPerSec,
        )} tok/s generation speed, calls finished in the last minute`}
      >
        {formatRate(row.recentTokPerSec)}
      </td>
      <td className="is-num" title={`${row.modelTimeMs} ms from start to last activity`}>
        {formatDuration(row.modelTimeMs)}
      </td>
    </tr>
  );
}
