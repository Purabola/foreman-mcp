import { useEffect } from "react";
import type { ReactNode } from "react";
import { buildHash, useRoute } from "./router.ts";
import type { Pane, Route } from "./router.ts";
import { useStore } from "./store.ts";
import { Panel } from "./ui/Panel.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";
import { StatusDot } from "./ui/StatusDot.tsx";
import { Sidebar } from "./ui/Sidebar.tsx";
import { DashboardPane } from "./panes/dashboard/index.tsx";
import { OpusPane } from "./panes/opus/index.tsx";
import { BuildersPane } from "./panes/builders/index.tsx";
import { TalkPane } from "./panes/talk/index.tsx";
import { DiffsPane } from "./panes/diffs/index.tsx";
import { UsagePane } from "./panes/usage/index.tsx";
import { Gallery } from "./dev/Gallery.tsx";
import type { ActionStatus, OpencodeGoUsage, Project } from "../shared/types.ts";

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

/** OpenCode Go windows in the status bar. Hidden when the service is off. */
export function GoStatus({ usage }: { usage: OpencodeGoUsage | null }) {
  if (usage === null) return null;
  const { rolling, weekly } = usage;
  const tone =
    rolling.limited || weekly.limited ? "is-err" : rolling.percent >= 80 || weekly.percent >= 80 ? "is-warn" : "";
  const rollingText = rolling.limited ? "Go limited" : `Go ${Math.round(rolling.percent)}%`;
  const weeklyText = weekly.limited ? "wk limited" : `wk ${Math.round(weekly.percent)}%`;
  return (
    <>
      <span className="status-sep" aria-hidden="true">
        ·
      </span>
      <span className={`status-item${tone.length > 0 ? ` ${tone}` : ""}`}>{rollingText} · 5h</span>
      <span className="status-sep" aria-hidden="true">
        ·
      </span>
      <span className={`status-item${tone.length > 0 ? ` ${tone}` : ""}`}>{weeklyText}</span>
    </>
  );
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

  const runningTotal = builders.filter((builder) => builder.state === "running").length;

  return (
    <div className="app">
      <Sidebar
        projects={projects}
        builders={builders}
        questions={questions}
        permissions={permissions}
        route={route}
      />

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
        <span
          className="status-item"
          title="combined generation speed of running builders (excludes prompt reading, tool time and waits)"
        >
          {snapshot === null ? "— tok/s" : formatRate(snapshot.usage.builders.aggregateTokPerSec)}
        </span>
        <span className="status-sep" aria-hidden="true">
          ·
        </span>
        <span className="status-item">
          {snapshot === null ? "— today" : `${formatCost(snapshot.usage.builders.today.costUsd)} today`}
        </span>
        <GoStatus usage={snapshot?.usage.opencodeGo ?? null} />
      </footer>
    </div>
  );
}
