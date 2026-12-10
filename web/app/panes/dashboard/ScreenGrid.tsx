// Several projects on screen: the main area splits into compact dashboards.
// Two sit side by side; three or four share a 2 x 2 grid (three leave the
// fourth cell empty). A click on a cell focuses its project, which the
// sidebar then acts on; the focused cell carries the accent outline.
import type { Builder, Plan, Project } from "../../../shared/types.ts";
import { buildHash } from "../../router.ts";
import { builderMark, builderSpan, cellStatus, formatSpan, gridClass, planProgress, shownBuilders, summarize } from "../../screen.ts";
import "./grid.css";

export interface ScreenGridProps {
  /** Keys on screen, in grid order. */
  keys: readonly string[];
  focused: string | null;
  projects: Project[];
  plans: Plan[];
  builders: Builder[];
  onFocus(key: string): void;
  /** For tests: the clock for running times. */
  now?: number;
}

/** asking first, then building, to review, queued, the rest; oldest first. */
function rank(builder: Builder): number {
  const order = { asking: 0, building: 1, review: 2, queued: 3, failed: 4, merged: 5 } as const;
  return order[builderMark(builder).kind];
}

interface CellProps {
  project: Project;
  plan: Plan | undefined;
  builders: Builder[];
  focused: boolean;
  onFocus(): void;
  now: number;
}

function ProjectCell({ project, plan, builders, focused, onFocus, now }: CellProps) {
  const summary = summarize(builders, project.key);
  const rows = shownBuilders(builders, project.key).sort(
    (a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt,
  );
  const progress = planProgress(plan);
  const titleId = `cell-${project.key}`;

  return (
    <section
      className={`screen-cell${focused ? " is-focus" : ""}`}
      aria-labelledby={titleId}
      onClick={onFocus}
    >
      <header className="cell-head">
        <h2 className="cell-title" id={titleId}>
          <button
            type="button"
            className="cell-focus"
            aria-pressed={focused}
            title={focused ? `${project.name} is focused` : `Focus ${project.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onFocus();
            }}
          >
            {project.name}
          </button>
        </h2>
        <span className="cell-status">{cellStatus(summary)}</span>
      </header>

      {progress !== null && progress.total > 0 && (
        <div className="cell-plan-row">
          <div
            className="cell-plan"
            role="img"
            aria-label={`Plan: ${progress.done} of ${progress.total} steps done`}
          >
            {progress.steps.map((status, index) => (
              <i key={index} className={`cell-step is-${status}`} />
            ))}
          </div>
          <span className="cell-plan-count" aria-hidden="true">
            {progress.done}/{progress.total}
          </span>
        </div>
      )}

      {rows.length === 0 ? (
        <p className="cell-idle">{plan === undefined ? "No plan yet." : "No builders running."}</p>
      ) : (
        <ul className="cell-rows">
          {rows.map((builder) => {
            const mark = builderMark(builder);
            const span = builderSpan(builder, now);
            return (
              <li key={builder.id} className={`cell-row is-${mark.kind}`}>
                <span className="cell-mark" aria-hidden="true">
                  {mark.glyph}
                </span>
                <a
                  className="cell-row-title"
                  href={buildHash({ kind: "builder", project: project.key, taskId: builder.id })}
                  title={builder.title}
                  onClick={(event) => event.stopPropagation()}
                >
                  {builder.title}
                </a>
                <span className="cell-row-state">
                  <span className="cell-word">{mark.word}</span>
                  {span !== null && mark.kind !== "asking" && ` · ${formatSpan(span)}`}
                </span>
                {builder.openQuestion !== undefined && (
                  <span className="cell-ask" title={builder.openQuestion.text}>
                    asks: {builder.openQuestion.text}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function ScreenGrid({ keys, focused, projects, plans, builders, onFocus, now }: ScreenGridProps) {
  const byKey = new Map(projects.map((project) => [project.key, project]));
  const shown = keys.flatMap((key) => {
    const project = byKey.get(key);
    return project === undefined ? [] : [project];
  });
  const clock = now ?? Date.now();

  return (
    <div className={`screen-grid ${gridClass(shown.length)}`} data-count={shown.length}>
      {shown.map((project) => (
        <ProjectCell
          key={project.key}
          project={project}
          plan={plans.find((plan) => plan.project === project.key)}
          builders={builders}
          focused={project.key === focused}
          onFocus={() => onFocus(project.key)}
          now={clock}
        />
      ))}
    </div>
  );
}
