import { useEffect } from "react";
import type { ComponentType, ReactNode } from "react";
import { buildHash, useRoute } from "./router.ts";
import type { Pane, Route } from "./router.ts";
import { useStore } from "./store.ts";
import type { IconProps } from "./ui/icons.tsx";
import {
  IconBuilders,
  IconDashboard,
  IconDiff,
  IconOpus,
  IconTalk,
  IconUsage,
} from "./ui/icons.tsx";
import { Panel } from "./ui/Panel.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";
import { StatusDot } from "./ui/StatusDot.tsx";
import { DashboardPane } from "./panes/dashboard/index.tsx";
import { OpusPane } from "./panes/opus/index.tsx";
import { BuildersPane } from "./panes/builders/index.tsx";
import { TalkPane } from "./panes/talk/index.tsx";
import { DiffsPane } from "./panes/diffs/index.tsx";
import { UsagePane } from "./panes/usage/index.tsx";
import { Gallery } from "./dev/Gallery.tsx";
import type { ActionStatus, Project } from "../shared/types.ts";

interface NavItem {
  pane: Pane;
  label: string;
  Icon: ComponentType<IconProps>;
  count?: number;
  needsYou?: boolean;
}

const CONNECTION_STATUS: Record<"connecting" | "live" | "down", ActionStatus> = {
  connecting: "waiting",
  live: "ok",
  down: "error",
};

function formatCost(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(3)}`;
}

function formatRate(tokPerSec: number): string {
  return `${tokPerSec.toFixed(1)} tok/s`;
}

/** The project with the newest lastActivityAt, for when the URL names none. */
function newestProject(projects: Project[]): Project | undefined {
  let newest: Project | undefined;
  for (const project of projects) {
    if (newest === undefined || (project.lastActivityAt ?? 0) > (newest.lastActivityAt ?? 0)) {
      newest = project;
    }
  }
  return newest;
}

function renderRoute(route: Route): ReactNode {
  if (route.kind === "gallery") {
    if (!import.meta.env.DEV) {
      return (
        <Panel title="Gallery">
          <EmptyState title="Dev route only" body="Run the Vite dev server to see it." />
        </Panel>
      );
    }
    return <Gallery />;
  }

  if (route.kind === "builder") return <BuildersPane taskId={route.taskId} />;

  switch (route.pane) {
    case "dashboard":
      return <DashboardPane />;
    case "opus":
      return <OpusPane />;
    case "builders":
      return <BuildersPane />;
    case "talk":
      return <TalkPane />;
    case "diffs":
      return <DiffsPane />;
    case "usage":
      return <UsagePane />;
  }
}

export function App() {
  const snapshot = useStore((state) => state.snapshot);
  const connection = useStore((state) => state.connection);
  const route = useRoute();

  const projects = snapshot?.projects ?? [];
  const builders = snapshot?.builders ?? [];
  const questions = snapshot?.questions ?? [];
  const permissions = snapshot?.permissions ?? [];

  const routedKey = route.kind === "pane" || route.kind === "builder" ? route.project : null;
  const newest = newestProject(projects);
  const activeProject =
    (routedKey === null ? undefined : projects.find((project) => project.key === routedKey)) ??
    newest;
  const activeKey = activeProject?.key ?? null;

  const currentPane: Pane =
    route.kind === "pane" ? route.pane : route.kind === "builder" ? "builders" : "dashboard";

  // Land on the most recently active project's dashboard when the hash names none.
  useEffect(() => {
    if (route.kind === "gallery") return;
    if (newest === undefined) return;
    if (route.project !== null && projects.some((project) => project.key === route.project)) return;
    window.location.hash = buildHash({
      kind: "pane",
      project: newest.key,
      pane: currentPane,
    });
  }, [route, projects, newest, currentPane]);

  const needsYouTotal = questions.filter((q) => q.answer === undefined).length + permissions.length;

  useEffect(() => {
    document.title = needsYouTotal > 0 ? `(${needsYouTotal}) Foreman` : "Foreman";
  }, [needsYouTotal]);

  const runningForProject = builders.filter(
    (builder) => builder.project === activeKey && builder.state === "running",
  ).length;
  const needsYouForProject =
    questions.filter((question) => question.project === activeKey).length +
    permissions.filter((permission) => permission.project === activeKey).length;
  const runningTotal = builders.filter((builder) => builder.state === "running").length;

  const nav: NavItem[] = [
    {
      pane: "dashboard",
      label: "Dashboard",
      Icon: IconDashboard,
      count: needsYouForProject,
      needsYou: true,
    },
    { pane: "opus", label: "Opus", Icon: IconOpus },
    { pane: "builders", label: "Builders", Icon: IconBuilders, count: runningForProject },
    { pane: "talk", label: "Talk", Icon: IconTalk },
    { pane: "diffs", label: "Diffs", Icon: IconDiff },
    { pane: "usage", label: "Usage", Icon: IconUsage },
  ];

  const onProjectChange = (key: string) => {
    window.location.hash = buildHash({ kind: "pane", project: key, pane: currentPane });
  };

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-name">Foreman</span>
          <span className="brand-mode">mission control</span>
        </div>

        <div className="switcher">
          <label className="field-label" htmlFor="project-switcher">
            Project
          </label>
          <select
            id="project-switcher"
            className="project-select"
            value={activeKey ?? ""}
            onChange={(event) => onProjectChange(event.target.value)}
            disabled={projects.length === 0}
          >
            {projects.length === 0 && <option value="">No projects</option>}
            {projects.map((project) => (
              <option key={project.key} value={project.key}>
                {project.name}
              </option>
            ))}
          </select>
          {activeProject !== undefined && (
            <span className="project-branch" title={activeProject.root}>
              {activeProject.branch ?? "detached"}
            </span>
          )}
        </div>

        <nav className="nav" aria-label="Panes">
          {nav.map((item) => {
            const active = route.kind !== "gallery" && currentPane === item.pane;
            const hasCount = item.count !== undefined && item.count > 0;
            return (
              <a
                key={item.pane}
                className="nav-link"
                href={
                  activeKey === null
                    ? "#/"
                    : buildHash({ kind: "pane", project: activeKey, pane: item.pane })
                }
                aria-current={active ? "page" : undefined}
              >
                <item.Icon className="nav-icon" size={16} />
                <span className="nav-label">{item.label}</span>
                {hasCount &&
                  (item.needsYou === true ? (
                    <span className="nav-badge">{item.count}</span>
                  ) : (
                    <span className="nav-count">{item.count}</span>
                  ))}
              </a>
            );
          })}
        </nav>
      </aside>

      <main className="main">
        <div className="pane">{renderRoute(route)}</div>
      </main>

      <footer className="statusbar">
        <span className="status-item">
          <StatusDot
            status={CONNECTION_STATUS[connection]}
            label={`connection ${connection}`}
            className="status-dot-sm"
          />
          <span className="status-word">{connection}</span>
        </span>
        <span className="status-sep" aria-hidden="true">
          ·
        </span>
        <span className="status-item">{runningTotal} builders running</span>
        <span className="status-sep" aria-hidden="true">
          ·
        </span>
        <span className="status-item">
          {snapshot === null ? "— tok/s" : formatRate(snapshot.usage.builders.aggregateTokPerSec)}
        </span>
        <span className="status-sep" aria-hidden="true">
          ·
        </span>
        <span className="status-item">
          {snapshot === null ? "— today" : `${formatCost(snapshot.usage.builders.today.costUsd)} today`}
        </span>
      </footer>
    </div>
  );
}
