// The sidebar: the project picker, one set of pane links for the focused
// project, the projects on screen when there is more than one, and Add
// project. The picker lists projects in the saved sidebar order (see
// sidebarOrder.ts); new projects join at the end, newest activity first.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType } from "react";
import type { Builder, PermissionRequest, Project, Question } from "../../shared/types.ts";
import { buildHash } from "../router.ts";
import type { Pane, Route } from "../router.ts";
import { openNeeds, summarize } from "../screen.ts";
import type { IconProps } from "./icons.tsx";
import { IconBuilders, IconDashboard, IconDiff, IconPlus, IconTalk, IconUsage, IconX } from "./icons.tsx";
import { AddProjectDialog } from "./AddProjectDialog.tsx";
import { ProjectPicker } from "./ProjectPicker.tsx";
import { inOrder, keptOrder, loadOrder, mergeOrder, saveOrder } from "./sidebarOrder.ts";
import "./sidebar.css";

interface NavPane {
  pane: Pane;
  label: string;
  Icon: ComponentType<IconProps>;
}

// The Opus pane is hidden (see HIDDEN_PANES in router.ts); its code stays.
const NAV_PANES: NavPane[] = [
  { pane: "dashboard", label: "Dashboard", Icon: IconDashboard },
  { pane: "builders", label: "Builders", Icon: IconBuilders },
  { pane: "talk", label: "Talk", Icon: IconTalk },
  { pane: "diffs", label: "Diffs", Icon: IconDiff },
  { pane: "usage", label: "Usage", Icon: IconUsage },
];

export interface SidebarProps {
  projects: Project[];
  builders: Builder[];
  questions: Question[];
  permissions: PermissionRequest[];
  route: Route;
  /**
   * True once the first snapshot has arrived. The saved order is not written
   * before then. Defaults to "there are projects".
   */
  loaded?: boolean;
  /** Keys on screen, in grid order. Defaults to the routed project alone. */
  onScreen?: readonly string[];
  /** Focus another project (picker name, on-screen chip). */
  onSwitch?: (key: string) => void;
  /** Tick or untick a project in the picker. */
  onToggle?: (key: string) => void;
  /** Take a project off the screen. */
  onRemove?: (key: string) => void;
}

function paneOfRoute(route: Route): Pane | null {
  if (route.kind === "pane") return route.pane;
  if (route.kind === "builder") return "builders";
  return null;
}

function routedProject(route: Route): string | null {
  if (route.kind === "pane" || route.kind === "builder") return route.project;
  return null;
}

function goTo(key: string, pane: Pane): void {
  window.location.hash = buildHash({ kind: "pane", project: key, pane });
}

export function Sidebar({
  projects,
  builders,
  questions,
  permissions,
  route,
  loaded,
  onScreen,
  onSwitch,
  onToggle,
  onRemove,
}: SidebarProps) {
  const [addOpen, setAddOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const focused = routedProject(route);
  const activePane = paneOfRoute(route);
  const on = onScreen ?? (focused === null ? [] : [focused]);

  const [savedOrder] = useState<string[]>(loadOrder);
  // `order` is for display; `kept` is what is saved, with keys of projects
  // not known right now kept, so they keep their place if they come back.
  const order = useMemo(() => mergeOrder(savedOrder, projects), [savedOrder, projects]);
  const kept = useMemo(() => keptOrder(savedOrder, projects), [savedOrder, projects]);
  const ready = loaded ?? projects.length > 0;
  useEffect(() => {
    if (ready) saveOrder(kept);
  }, [ready, kept]);
  const ordered = inOrder(order, projects);
  const byKey = new Map(projects.map((project) => [project.key, project]));
  const picked = focused === null ? undefined : byKey.get(focused);

  const switchTo = onSwitch ?? ((key: string) => goTo(key, activePane ?? "dashboard"));

  const needsYou =
    picked === undefined
      ? 0
      : openNeeds(questions, picked.key) +
        permissions.filter((permission) => permission.project === picked.key).length;
  const summary = picked === undefined ? null : summarize(builders, picked.key);

  function closeAdd(): void {
    setAddOpen(false);
    addButtonRef.current?.focus();
  }

  function navExtra(pane: Pane) {
    if (summary === null) return null;
    if (pane === "dashboard" && needsYou > 0) {
      return (
        <span className="nav-badge" aria-label={`${needsYou} need you`}>
          {needsYou}
        </span>
      );
    }
    if (pane === "builders") {
      if (summary.asking > 0) return <span className="nav-count is-warn">{summary.asking} asking</span>;
      const running = summary.building;
      return running > 0 ? <span className="nav-count">{running}</span> : null;
    }
    if (pane === "diffs" && summary.review > 0) return <span className="nav-count">{summary.review}</span>;
    return null;
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand">
          <span className="brand-name">Foreman</span>
          <span className="brand-mode">mission control</span>
        </div>
        {projects.length > 0 && (
          <ProjectPicker
            projects={ordered}
            builders={builders}
            current={picked?.key ?? null}
            onScreen={on}
            onSwitch={switchTo}
            onToggle={(key) => onToggle?.(key)}
          />
        )}
      </div>

      <div className="sidebar-body">
        {picked !== undefined && (
          <nav className="nav" aria-label="Panes">
            {NAV_PANES.map((item) => (
              <a
                key={item.pane}
                className="nav-link"
                href={buildHash({ kind: "pane", project: picked.key, pane: item.pane })}
                aria-current={activePane === item.pane ? "page" : undefined}
              >
                <item.Icon className="nav-icon" size={16} />
                <span className="nav-label">{item.label}</span>
                {navExtra(item.pane)}
              </a>
            ))}
          </nav>
        )}

        {projects.length === 0 && <p className="sidebar-empty">No projects yet.</p>}
      </div>

      {on.length > 1 && (
        <section className="onscreen" aria-labelledby="onscreen-heading">
          <h2 className="sidebar-heading" id="onscreen-heading">
            On screen
          </h2>
          <ul className="onscreen-list">
            {on.map((key) => {
              const project = byKey.get(key);
              if (project === undefined) return null;
              const isFocused = key === focused;
              return (
                <li key={key} className={`onscreen-chip${isFocused ? " is-focus" : ""}`}>
                  <button
                    type="button"
                    className="onscreen-name"
                    aria-current={isFocused ? "true" : undefined}
                    title={project.root}
                    onClick={() => switchTo(key)}
                  >
                    {project.name}
                  </button>
                  <button
                    type="button"
                    className="icon-btn onscreen-remove"
                    aria-label={`Remove ${project.name} from the screen`}
                    onClick={() => onRemove?.(key)}
                  >
                    <IconX size={12} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="sidebar-add">
        <button
          ref={addButtonRef}
          type="button"
          className="btn btn-ghost btn-md sidebar-add-btn"
          aria-haspopup="dialog"
          onClick={() => setAddOpen(true)}
        >
          <IconPlus size={16} className="btn-icon" />
          <span>Add project</span>
        </button>
      </div>

      <AddProjectDialog open={addOpen} onClose={closeAdd} />
    </aside>
  );
}
