// Pure helpers for the builders pane. Kept out of the components so the
// filter rules and the live-merge rule can be tested without a DOM.
import type { Action, Builder, Question, TaskState } from "../../../shared/types.ts";

export type BuilderFilter = "all" | "active" | "asking" | "done" | "merged" | "discarded";

export interface FilterChip {
  key: BuilderFilter;
  label: string;
}

/** The chips, in display order. Merged and discarded are separate buckets. */
export const FILTERS: FilterChip[] = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "asking", label: "Asking" },
  { key: "done", label: "Done" },
  { key: "merged", label: "Merged" },
  { key: "discarded", label: "Discarded" },
];

const ACTIVE_STATES: ReadonlySet<TaskState> = new Set<TaskState>(["starting", "running"]);

/**
 * All is every builder that is not finished and put away: merged and
 * discarded builders show up only under their own chips.
 */
export function matchesFilter(builder: Builder, filter: BuilderFilter): boolean {
  switch (filter) {
    case "all":
      return builder.state !== "merged" && builder.state !== "discarded";
    case "active":
      return ACTIVE_STATES.has(builder.state);
    case "asking":
      return builder.openQuestion !== undefined;
    case "done":
      return builder.state === "done";
    case "merged":
      return builder.state === "merged";
    case "discarded":
      return builder.state === "discarded";
  }
}

export function countFilter(builders: Builder[], filter: BuilderFilter): number {
  let count = 0;
  for (const builder of builders) if (matchesFilter(builder, filter)) count += 1;
  return count;
}

function matchesQuery(builder: Builder, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  if (wanted.length === 0) return true;
  return (
    builder.title.toLowerCase().includes(wanted) || builder.id.toLowerCase().includes(wanted)
  );
}

/** Chip and search box are combined: both must match. */
export function filterBuilders(
  builders: Builder[],
  filter: BuilderFilter,
  query: string,
): Builder[] {
  return builders.filter(
    (builder) => matchesFilter(builder, filter) && matchesQuery(builder, query),
  );
}

function rank(builder: Builder): number {
  if (builder.openQuestion !== undefined) return 0;
  if (builder.stalled) return 1;
  switch (builder.state) {
    case "running":
    case "starting":
      return 2;
    case "queued":
      return 3;
    case "done":
      return 4;
    case "stopped":
      return 5;
    case "failed":
      return 6;
    default:
      return 7;
  }
}

/** Asking first, then running, queued, done; oldest first inside a rank. */
export function sortBuilders(builders: Builder[]): Builder[] {
  return builders
    .slice()
    .sort(
      (a, b) =>
        rank(a) - rank(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
}

/**
 * The full history from TaskDetail plus the actions the live store has seen
 * since. Deduped by id (the live copy wins, it may have a newer status),
 * sorted oldest first so the newest row lands at the bottom.
 */
export function mergeActions(base: Action[], live: Action[]): Action[] {
  const byId = new Map<string, Action>();
  for (const action of base) byId.set(action.id, action);
  for (const action of live) byId.set(action.id, action);
  return [...byId.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/**
 * TaskDetail questions plus any still-open questions the store knows about.
 * The open copy wins (it is the freshest wording); answered ones stay as the
 * detail gave them.
 */
export function mergeQuestions(base: Question[], open: Question[]): Question[] {
  const byId = new Map<string, Question>();
  for (const question of base) byId.set(question.id, question);
  for (const question of open) byId.set(question.id, question);
  return [...byId.values()].sort(
    (a, b) => a.askedAt - b.askedAt || a.id.localeCompare(b.id),
  );
}

/**
 * A stable key for the set of open questions of one task. The detail page
 * refetches when this changes, so an answer given elsewhere (by Opus) reaches
 * the Questions list without a manual reload.
 */
export function openQuestionKey(questions: Question[]): string {
  return questions
    .map((question) => question.id)
    .sort()
    .join(",");
}
