// The project sidebar. One full section per project that is active or was one
// of the last VISITED_KEEP projects opened; the rest collapse into "Other
// projects". Both lists follow one order that only the user changes: drag a
// project, or press Option+Up/Down on its name. Moves glide, leaving sections
// fade, so nothing jumps. Brand and Add project stay pinned, the body scrolls.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, DragEvent, KeyboardEvent } from "react";
import type {
  Builder,
  PermissionRequest,
  Project,
  Question,
} from "../../shared/types.ts";
import { buildHash } from "../router.ts";
import type { Pane, Route } from "../router.ts";
import { forgetProject } from "../api.ts";
import { Button } from "./Button.tsx";
import type { IconProps } from "./icons.tsx";
import {
  IconBuilders,
  IconDashboard,
  IconDiff,
  IconOpus,
  IconPlus,
  IconTalk,
  IconTrash,
  IconUsage,
} from "./icons.tsx";
import { AddProjectDialog } from "./AddProjectDialog.tsx";
import { inOrder, loadOrder, mergeOrder, moveAmongPeers, moveNextTo, saveOrder } from "./sidebarOrder.ts";
import { useGlide, useLeaving } from "./listMotion.ts";
import "./sidebar.css";

interface NavPane {
  pane: Pane;
  label: string;
  Icon: ComponentType<IconProps>;
}

const NAV_PANES: NavPane[] = [
  { pane: "dashboard", label: "Dashboard", Icon: IconDashboard },
  { pane: "opus", label: "Opus", Icon: IconOpus },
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

/** Opened projects that keep a full section after the route moves on. */
export const VISITED_KEEP = 3;

/**
 * The projects that get a full section, in sidebar order: active ones, the
 * current route's, and the last few opened. Opening a project never moves it.
 */
export function sectionProjects(ordered: Project[], route: Route, visited: readonly string[]): Project[] {
  const currentKey = routedProject(route);
  const recent = new Set(visited);
  return ordered.filter((project) => project.active || project.key === currentKey || recent.has(project.key));
}

export function otherProjects(ordered: Project[], sections: Project[]): Project[] {
  const shown = new Set(sections.map((project) => project.key));
  return ordered.filter((project) => !shown.has(project.key));
}

type ListName = "sections" | "others";

interface DragState {
  key: string;
  list: ListName;
}

interface DropState {
  key: string;
  side: "before" | "after";
}

export function Sidebar({ projects, builders, questions, permissions, route }: SidebarProps) {
  const [addOpen, setAddOpen] = useState(false);
  const [forgetKey, setForgetKey] = useState<string | null>(null);
  const [forgetError, setForgetError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const routedKey = routedProject(route);
  const activePane = paneOfRoute(route);

  const [savedOrder, setSavedOrder] = useState<string[]>(loadOrder);
  const order = useMemo(() => mergeOrder(savedOrder, projects), [savedOrder, projects]);
  useEffect(() => saveOrder(order), [order]);

  // Most recent first. Kept in state so switching projects does not drop the
  // one you just left.
  const [visited, setVisited] = useState<string[]>(routedKey === null ? [] : [routedKey]);
  useEffect(() => {
    if (routedKey === null) return;
    setVisited((current) =>
      current[0] === routedKey ? current : [routedKey, ...current.filter((key) => key !== routedKey)].slice(0, VISITED_KEEP),
    );
  }, [routedKey]);

  const ordered = inOrder(order, projects);
  const sections = sectionProjects(ordered, route, visited);
  const others = otherProjects(ordered, sections);
  const byKey = new Map(projects.map((project) => [project.key, project]));
  const sectionKeys = sections.map((project) => project.key);
  const { rendered: renderedSections, leaving } = useLeaving(sectionKeys);

  const bodyRef = useRef<HTMLDivElement>(null);
  useGlide(bodyRef);

  const [drag, setDrag] = useState<DragState | null>(null);
  const [drop, setDrop] = useState<DropState | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [refocus, setRefocus] = useState<string | null>(null);

  // A keyboard move re-inserts the focused link; put focus back on it.
  useEffect(() => {
    if (refocus === null) return;
    const links = bodyRef.current?.querySelectorAll<HTMLElement>("[data-move-key]") ?? [];
    Array.from(links).find((link) => link.dataset.moveKey === refocus)?.focus();
    setRefocus(null);
  }, [refocus]);

  function reorder(next: string[]): void {
    setSavedOrder(next);
  }

  function dragProps(project: Project, list: ListName) {
    return {
      onDragStart(event: DragEvent<HTMLElement>) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", project.name);
        const item = event.currentTarget.closest<HTMLElement>("[data-glide]");
        if (item !== null && list === "sections") event.dataTransfer.setDragImage(item, 16, 12);
        setDrag({ key: project.key, list });
      },
      onDragEnd() {
        setDrag(null);
        setDrop(null);
      },
    };
  }

  function dropProps(project: Project, list: ListName) {
    return {
      onDragOver(event: DragEvent<HTMLElement>) {
        if (drag === null || drag.list !== list || drag.key === project.key) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const box = event.currentTarget.getBoundingClientRect();
        const side = event.clientY < box.top + box.height / 2 ? "before" : "after";
        if (drop?.key !== project.key || drop.side !== side) setDrop({ key: project.key, side });
      },
      onDrop(event: DragEvent<HTMLElement>) {
        if (drag === null || drag.list !== list) return;
        event.preventDefault();
        if (drop !== null) {
          reorder(moveNextTo(order, drag.key, drop.key, drop.side));
          setAnnouncement(`${byKey.get(drag.key)?.name ?? "Project"} moved`);
        }
        setDrag(null);
        setDrop(null);
      },
    };
  }

  function moveKeys(project: Project, peers: Project[]) {
    return (event: KeyboardEvent<HTMLElement>) => {
      if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      event.preventDefault();
      const keys = peers.map((peer) => peer.key);
      const direction = event.key === "ArrowUp" ? -1 : 1;
      const next = moveAmongPeers(order, keys, project.key, direction);
      reorder(next);
      const position = next.filter((key) => keys.includes(key)).indexOf(project.key) + 1;
      setAnnouncement(`${project.name}, ${position} of ${keys.length}`);
      setRefocus(project.key);
    };
  }

  function dropClass(project: Project): string {
    if (drop?.key !== project.key) return "";
    return drop.side === "before" ? " is-drop-before" : " is-drop-after";
  }

  function closeAdd(): void {
    setAddOpen(false);
    addButtonRef.current?.focus();
  }

  async function confirmForget(project: Project): Promise<void> {
    setForgetting(true);
    setForgetError(null);
    try {
      await forgetProject(project.key);
      setForgetKey(null);
    } catch (error) {
      setForgetError(error instanceof Error ? error.message : String(error));
    } finally {
      setForgetting(false);
    }
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand">
          <span className="brand-name">Foreman</span>
          <span className="brand-mode">mission control</span>
        </div>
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
      </div>

      <div className="sidebar-body" ref={bodyRef}>
        {renderedSections.map((key) => {
          const project = byKey.get(key);
          if (project === undefined) return null;
          const isLeaving = leaving.has(key);
          const needsYou =
            questions.filter(
              (question) => question.project === project.key && question.answer === undefined,
            ).length + permissions.filter((permission) => permission.project === project.key).length;
          const running = builders.filter(
            (builder) => builder.project === project.key && builder.state === "running",
          ).length;
          const headingId = `project-section-${project.key}`;
          const classes =
            "project-section" +
            (isLeaving ? " is-leaving" : "") +
            (drag?.key === project.key ? " is-dragging" : "") +
            dropClass(project);
          return (
            <section
              className={classes}
              key={project.key}
              data-glide={`s:${project.key}`}
              aria-labelledby={isLeaving ? undefined : headingId}
              aria-hidden={isLeaving || undefined}
              inert={isLeaving || undefined}
              {...(isLeaving ? {} : dropProps(project, "sections"))}
            >
              <div
                className="project-head"
                draggable={!isLeaving}
                title="Drag to reorder"
                {...(isLeaving ? {} : dragProps(project, "sections"))}
              >
                <a
                  className="project-name"
                  id={isLeaving ? undefined : headingId}
                  href={buildHash({ kind: "pane", project: project.key, pane: "dashboard" })}
                  title={project.root}
                  aria-describedby="sidebar-move-hint"
                  draggable={false}
                  data-move-key={isLeaving ? undefined : project.key}
                  onKeyDown={moveKeys(project, sections)}
                >
                  {project.name}
                </a>
                <span className="project-branch">{project.branch ?? "detached"}</span>
                {needsYou > 0 && (
                  <span className="project-badge" aria-label={`${needsYou} need you`}>
                    {needsYou}
                  </span>
                )}
              </div>
              <nav className="nav" aria-label={`${project.name} panes`}>
                {NAV_PANES.map((item) => {
                  const count = item.pane === "dashboard" ? needsYou : item.pane === "builders" ? running : 0;
                  const isCurrent =
                    project.key === routedKey && activePane === item.pane;
                  return (
                    <a
                      key={item.pane}
                      className="nav-link"
                      href={buildHash({ kind: "pane", project: project.key, pane: item.pane })}
                      aria-current={isCurrent ? "page" : undefined}
                    >
                      <item.Icon className="nav-icon" size={16} />
                      <span className="nav-label">{item.label}</span>
                      {count > 0 &&
                        (item.pane === "dashboard" ? (
                          <span className="nav-badge">{count}</span>
                        ) : (
                          <span className="nav-count">{count}</span>
                        ))}
                    </a>
                  );
                })}
              </nav>
            </section>
          );
        })}

        {others.length > 0 && (
          <section className="other-section" aria-labelledby="other-projects-heading">
            <h2 className="sidebar-heading" id="other-projects-heading">
              Other projects
            </h2>
            <ul className="other-list">
              {others.map((project) => {
                const hasBuilders = builders.some((builder) => builder.project === project.key);
                const canForget = project.registered && !hasBuilders;
                const confirming = forgetKey === project.key;
                return (
                  <li
                    className={
                      "other-row" + (drag?.key === project.key ? " is-dragging" : "") + dropClass(project)
                    }
                    key={project.key}
                    data-glide={`o:${project.key}`}
                    draggable={!confirming}
                    {...(confirming ? {} : dragProps(project, "others"))}
                    {...dropProps(project, "others")}
                  >
                    {confirming ? (
                      <div className="forget-confirm" role="group" aria-label={`Forget ${project.name}`}>
                        <span className="other-name">{project.name}</span>
                        <span className="forget-question">Forget?</span>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={forgetting}
                          onClick={() => void confirmForget(project)}
                        >
                          Forget
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={forgetting}
                          onClick={() => {
                            setForgetKey(null);
                            setForgetError(null);
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    ) : (
                      <>
                        <a
                          className="other-link"
                          href={buildHash({ kind: "pane", project: project.key, pane: "dashboard" })}
                          title={project.root}
                          aria-describedby="sidebar-move-hint"
                          draggable={false}
                          data-move-key={project.key}
                          onKeyDown={moveKeys(project, others)}
                        >
                          <span className="other-name">{project.name}</span>
                          <span className="other-branch">{project.branch ?? "detached"}</span>
                        </a>
                        {canForget && (
                          <button
                            type="button"
                            className="icon-btn other-forget"
                            aria-label={`Forget ${project.name}`}
                            onClick={() => {
                              setForgetKey(project.key);
                              setForgetError(null);
                            }}
                          >
                            <IconTrash size={16} />
                          </button>
                        )}
                      </>
                    )}
                    {confirming && forgetError !== null && (
                      <p className="forget-error" role="alert">
                        {forgetError}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {projects.length === 0 && <p className="sidebar-empty">No projects yet.</p>}
      </div>

      <p className="sidebar-live" id="sidebar-move-hint">
        Drag, or press Option and the up or down arrow, to move this project.
      </p>
      <p className="sidebar-live" aria-live="polite">
        {announcement}
      </p>

      <AddProjectDialog open={addOpen} onClose={closeAdd} />
    </aside>
  );
}
