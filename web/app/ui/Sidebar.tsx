// The project sidebar. One full section per project that is active or is the
// project in the current route; the rest collapse into "Other projects".
// Brand and Add project stay pinned, the body scrolls.
import { useRef, useState } from "react";
import type { ComponentType } from "react";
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

function byActivity(a: Project, b: Project): number {
  return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
}

/**
 * The projects that get a full section: the current route's project first,
 * then the other active projects, newest activity first.
 */
export function sectionProjects(projects: Project[], route: Route): Project[] {
  const currentKey = routedProject(route);
  const current = projects.find((project) => project.key === currentKey);
  const rest = projects
    .filter((project) => project.key !== currentKey && project.active)
    .sort(byActivity);
  return current === undefined ? rest : [current, ...rest];
}

export function otherProjects(projects: Project[], sections: Project[]): Project[] {
  const shown = new Set(sections.map((project) => project.key));
  return projects.filter((project) => !shown.has(project.key)).sort(byActivity);
}

export function Sidebar({ projects, builders, questions, permissions, route }: SidebarProps) {
  const [addOpen, setAddOpen] = useState(false);
  const [forgetKey, setForgetKey] = useState<string | null>(null);
  const [forgetError, setForgetError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const sections = sectionProjects(projects, route);
  const others = otherProjects(projects, sections);
  const routedKey = routedProject(route);
  const activePane = paneOfRoute(route);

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

      <div className="sidebar-body">
        {sections.map((project) => {
          const needsYou =
            questions.filter(
              (question) => question.project === project.key && question.answer === undefined,
            ).length + permissions.filter((permission) => permission.project === project.key).length;
          const running = builders.filter(
            (builder) => builder.project === project.key && builder.state === "running",
          ).length;
          const headingId = `project-section-${project.key}`;
          return (
            <section
              className="project-section"
              key={project.key}
              aria-labelledby={headingId}
            >
              <div className="project-head">
                <a
                  className="project-name"
                  id={headingId}
                  href={buildHash({ kind: "pane", project: project.key, pane: "dashboard" })}
                  title={project.root}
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
                  <li className="other-row" key={project.key}>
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

      <AddProjectDialog open={addOpen} onClose={closeAdd} />
    </aside>
  );
}
