import type { Builder, PermissionRequest, Project, Question } from "../../../shared/types.ts";
import { answerTask, resolvePermission } from "../../api.ts";
import { buildHash, useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { BuilderCard } from "../../ui/BuilderCard.tsx";
import { PermissionCard } from "../../ui/PermissionCard.tsx";
import { PlanBar } from "../../ui/PlanBar.tsx";
import { QuestionCard } from "../../ui/QuestionCard.tsx";
import { DiffsSnapshot } from "./DiffsSnapshot.tsx";
import { RulesPanel } from "./RulesPanel.tsx";
import { TalkSnapshot } from "./TalkSnapshot.tsx";
import "./dash-row.css";

/** The project with the most recent activity, for when the URL names none. */
function newestProject(projects: Project[]): Project | undefined {
  let newest: Project | undefined;
  for (const project of projects) {
    if (
      newest === undefined ||
      (project.lastActivityAt ?? 0) > (newest.lastActivityAt ?? 0)
    ) {
      newest = project;
    }
  }
  return newest;
}

type Need =
  | { kind: "question"; at: number; question: Question }
  | { kind: "permission"; at: number; request: PermissionRequest };

/** asking, stalled, running, done, queued, stopped, failed. */
function builderRank(builder: Builder): number {
  if (builder.openQuestion !== undefined) return 0;
  if (builder.stalled) return 1;
  if (builder.state === "running" || builder.state === "starting") return 2;
  if (builder.state === "done") return 3;
  if (builder.state === "queued") return 4;
  if (builder.state === "stopped") return 5;
  return 6;
}

function countByLabel(counts: Array<[number, string]>): string {
  return counts
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(" · ");
}

export function DashboardPane() {
  const snapshot = useStore((state) => state.snapshot);
  const route = useRoute();

  const projects = snapshot?.projects ?? [];
  const routedKey = route.kind === "pane" || route.kind === "builder" ? route.project : null;
  const activeProject =
    (routedKey === null ? undefined : projects.find((project) => project.key === routedKey)) ??
    newestProject(projects);

  if (snapshot === null) {
    return (
      <Panel title="Dashboard">
        <EmptyState
          title="Connecting"
          body="Waiting for the first snapshot from the foreman server."
        />
      </Panel>
    );
  }

  if (activeProject === undefined) {
    return (
      <Panel title="Dashboard">
        <EmptyState
          title="No projects yet"
          body="Start the foreman server and open a project to see its dashboard here."
        />
      </Panel>
    );
  }

  const key = activeProject.key;
  const plan = snapshot?.plans.find((item) => item.project === key);
  const builders = (snapshot?.builders ?? []).filter((builder) => builder.project === key);
  const questions = (snapshot?.questions ?? []).filter(
    (question) => question.project === key && question.answer === undefined,
  );
  const permissions = (snapshot?.permissions ?? []).filter(
    (request) => request.project === key,
  );

  const needs: Need[] = [
    ...questions.map((question): Need => ({ kind: "question", at: question.askedAt, question })),
    ...permissions.map(
      (request): Need => ({ kind: "permission", at: request.askedAt, request }),
    ),
  ].sort((a, b) => b.at - a.at);

  const visible = builders
    .filter((builder) => builder.state !== "merged" && builder.state !== "discarded")
    .sort((a, b) => builderRank(a) - builderRank(b) || a.createdAt - b.createdAt);

  const merged = builders.filter((builder) => builder.state === "merged").length;
  const discarded = builders.filter((builder) => builder.state === "discarded").length;

  const builderCounts = countByLabel([
    [visible.filter((b) => b.state === "running" || b.state === "starting").length, "running"],
    [visible.filter((b) => b.openQuestion !== undefined).length, "asking"],
    [visible.filter((b) => b.state === "queued").length, "queued"],
    [visible.filter((b) => b.state === "done").length, "done waiting for review"],
    [visible.filter((b) => b.stalled).length, "stalled"],
  ]);

  return (
    <div className="dash">
      {/* The Opus strip (ui/OpusStrip.tsx) is hidden with the Opus pane. */}
      {needs.length > 0 && (
        <Panel title="Needs you" count={needs.length}>
          <div className="needs-list">
            {needs.map((need) =>
              need.kind === "question" ? (
                <QuestionCard
                  key={`q-${need.question.id}`}
                  question={need.question}
                  builderTitle={
                    builders.find((builder) => builder.id === need.question.task)?.title ??
                    "No builder record"
                  }
                  onAnswer={async (text) => {
                    await answerTask(need.question.task, need.question.id, text);
                  }}
                />
              ) : (
                <PermissionCard
                  key={`p-${need.request.id}`}
                  request={need.request}
                  onResolve={async (allow) => {
                    await resolvePermission(need.request.id, allow);
                  }}
                />
              ),
            )}
          </div>
        </Panel>
      )}

      {plan === undefined ? (
        <Panel title="Plan">
          <EmptyState title="No plan yet." body="Opus sets one with the plan tool." />
        </Panel>
      ) : (
        <PlanBar plan={plan} />
      )}

      <Panel
        title="Builders"
        right={
          builderCounts.length > 0 ? (
            <span className="builders-counts">{builderCounts}</span>
          ) : undefined
        }
      >
        {visible.length === 0 ? (
          <EmptyState
            title="No builders yet"
            body="Opus starts one when it takes on a task."
          />
        ) : (
          <div className="builders-grid">
            {visible.map((builder) => (
              <BuilderCard
                key={builder.id}
                builder={builder}
                onOpen={() => {
                  window.location.hash = buildHash({
                    kind: "builder",
                    project: key,
                    taskId: builder.id,
                  });
                }}
              />
            ))}
          </div>
        )}
        <a
          className="builders-footer-link"
          href={buildHash({ kind: "pane", project: key, pane: "builders" })}
        >
          {merged} merged, {discarded} discarded
        </a>
      </Panel>

      {/* Rules, the latest talk and the diffs, side by side (stacked on narrow windows). */}
      <div className="dash-row">
        <RulesPanel key={key} project={key} />
        <TalkSnapshot key={`talk-${key}`} project={key} />
        <DiffsSnapshot project={key} />
      </div>
    </div>
  );
}
