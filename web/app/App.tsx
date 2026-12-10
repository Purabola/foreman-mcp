import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { buildHash, useRoute } from "./router.ts";
import type { Pane, Route } from "./router.ts";
import { useStore } from "./store.ts";
import { Panel } from "./ui/Panel.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";
import { StatusDot } from "./ui/StatusDot.tsx";
import { Sidebar } from "./ui/Sidebar.tsx";
import { IconX } from "./ui/icons.tsx";
import { DashboardPane } from "./panes/dashboard/index.tsx";
import { ScreenGrid } from "./panes/dashboard/ScreenGrid.tsx";
import { BuildersPane } from "./panes/builders/index.tsx";
import { TalkPane } from "./panes/talk/index.tsx";
import { DiffsPane } from "./panes/diffs/index.tsx";
import { UsagePane } from "./panes/usage/index.tsx";
import { Gallery } from "./dev/Gallery.tsx";
import { loadPicked, removeFromScreen, useScreen } from "./screen.ts";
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

// The Opus pane (panes/opus) is hidden: no route renders it. See HIDDEN_PANES
// in router.ts for how to bring it back.
//
// `reconnects` keys the panes that fetch history (builder detail, Talk): a
// stream that reopens after a drop remounts them, so they fetch again and
// show what was missed while it was down.
function renderRoute(route: Route, reconnects: number): ReactNode {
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

  if (route.kind === "builder") return <BuildersPane key={reconnects} taskId={route.taskId} />;

  if (route.kind === "task") {
    // App replaces this route as soon as the snapshot says where the task is.
    return (
      <Panel title="Task">
        <EmptyState title="Finding the task" body={`Looking up ${route.taskId}.`} />
      </Panel>
    );
  }

  switch (route.pane) {
    case "dashboard":
      return <DashboardPane />;
    case "builders":
      return <BuildersPane />;
    case "talk":
      return <TalkPane key={reconnects} />;
    case "diffs":
      return <DiffsPane />;
    case "usage":
      return <UsagePane />;
  }
}

export function App() {
  const snapshot = useStore((state) => state.snapshot);
  const connection = useStore((state) => state.connection);
  const reconnects = useStore((state) => state.reconnects);
  const route = useRoute();

  const projects = snapshot?.projects ?? [];
  const builders = snapshot?.builders ?? [];
  const questions = snapshot?.questions ?? [];
  const permissions = snapshot?.permissions ?? [];

  const routedKey = route.kind === "pane" || route.kind === "builder" ? route.project : null;
  const newest = newestProject(projects);
  const focused = routedKey !== null && projects.some((project) => project.key === routedKey) ? routedKey : null;
  const loaded = snapshot !== null;
  const screen = useScreen(projects, focused, loaded);

  const currentPane: Pane =
    route.kind === "pane" ? route.pane : route.kind === "builder" ? "builders" : "dashboard";

  // #/task/<id> (the Claude Code plugin's link): open that builder's detail in
  // its project. An id the snapshot does not know lands on the dashboard with
  // a short note, shown until the route moves on.
  const [missingTask, setMissingTask] = useState<{ id: string; hash: string } | null>(null);
  useEffect(() => {
    if (route.kind !== "task" || snapshot === null) return;
    const found = builders.find((builder) => builder.id === route.taskId);
    if (found !== undefined) {
      window.location.replace(buildHash({ kind: "builder", project: found.project, taskId: found.id }));
      return;
    }
    const picked = loadPicked();
    const target = projects.find((project) => project.key === picked) ?? newest;
    const hash = target === undefined ? "#/" : buildHash({ kind: "pane", project: target.key, pane: "dashboard" });
    setMissingTask({ id: route.taskId, hash });
    window.location.replace(hash);
  }, [route, snapshot, builders, projects, newest]);

  // Land on the last picked project when the hash names none, else on the
  // most recently active one.
  useEffect(() => {
    if (route.kind === "gallery" || route.kind === "task") return;
    if (newest === undefined) return;
    if (route.project !== null && projects.some((project) => project.key === route.project)) return;
    const picked = loadPicked();
    const target = projects.find((project) => project.key === picked) ?? newest;
    window.location.hash = buildHash({
      kind: "pane",
      project: target.key,
      pane: currentPane,
    });
  }, [route, projects, newest, currentPane]);

  function focusProject(key: string, pane: Pane = currentPane): void {
    if (key === routedKey && route.kind === "pane" && route.pane === pane) return;
    window.location.hash = buildHash({ kind: "pane", project: key, pane });
  }

  function switchProject(key: string): void {
    screen.switchTo(key);
    focusProject(key);
  }

  // Taking the focused project off the screen moves the focus to the first
  // one left.
  function unscreen(key: string): void {
    const next = removeFromScreen(screen.on, key);
    if (next.length === screen.on.length) return;
    screen.remove(key);
    if (key === focused) focusProject(next[0]);
  }

  function toggleProject(key: string): void {
    if (screen.on.includes(key)) unscreen(key);
    else screen.toggle(key);
  }

  // The grid needs at least two keys that name real projects; stale keys
  // alone must not leave the main area blank.
  const gridKeys = screen.on.filter((key) => projects.some((project) => project.key === key));
  const grid = route.kind === "pane" && route.pane === "dashboard" && snapshot !== null && gridKeys.length > 1;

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
        loaded={loaded}
        onScreen={screen.on}
        onSwitch={switchProject}
        onToggle={toggleProject}
        onRemove={unscreen}
      />

      <main className={`main${grid ? " is-grid" : ""}`}>
        {missingTask !== null && window.location.hash === missingTask.hash && (
          <p className="route-note" role="status">
            <span>
              Task <code>{missingTask.id}</code> not found. It may belong to a bench run or be gone.
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss"
              onClick={() => setMissingTask(null)}
            >
              <IconX size={14} />
            </button>
          </p>
        )}
        {grid ? (
          <ScreenGrid
            keys={gridKeys}
            focused={focused}
            projects={projects}
            plans={snapshot.plans}
            builders={builders}
            onFocus={(key) => focusProject(key, "dashboard")}
          />
        ) : (
          <div className="pane">{renderRoute(route, reconnects)}</div>
        )}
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
