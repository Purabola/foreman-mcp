// Which projects are on screen, and the short live summaries the picker and
// the grid cells show.
//
// The focused project is the one in the URL route; it is always on screen.
// More projects can be ticked in the picker, up to MAX_ON_SCREEN, and then the
// Dashboard pane splits the main area into a grid of compact dashboards. The
// list and the last picked project are kept in localStorage.
import { useEffect, useRef, useState } from "react";
import type { Builder, Plan, Project, Question } from "../shared/types.ts";

export const MAX_ON_SCREEN = 4;
export const SCREEN_STORAGE_KEY = "foreman.screen.on";
export const PICKED_STORAGE_KEY = "foreman.screen.picked";

// ── the on-screen list ──

/** Tick or untick `key`. The last project cannot leave; a fifth cannot join. */
export function toggleOnScreen(on: readonly string[], key: string): string[] {
  if (on.includes(key)) return removeFromScreen(on, key);
  if (on.length >= MAX_ON_SCREEN) return on.slice();
  return [...on, key];
}

export function removeFromScreen(on: readonly string[], key: string): string[] {
  if (!on.includes(key) || on.length <= 1) return on.slice();
  return on.filter((item) => item !== key);
}

/**
 * Switch the focus to `key`. A project already on screen just takes the focus;
 * any other takes the focused project's place, so the grid keeps its shape.
 */
export function switchOnScreen(on: readonly string[], focused: string | null, key: string): string[] {
  if (on.includes(key)) return on.slice();
  if (focused !== null && on.includes(focused)) return on.map((item) => (item === focused ? key : item));
  if (on.length === 0) return [key];
  if (on.length >= MAX_ON_SCREEN) return [...on.slice(0, MAX_ON_SCREEN - 1), key];
  return [...on, key];
}

/** The keys that still name a project, at most MAX_ON_SCREEN, no repeats. */
export function liveOnScreen(on: readonly string[], projects: readonly Project[]): string[] {
  const exists = new Set(projects.map((project) => project.key));
  const kept: string[] = [];
  for (const key of on) {
    if (exists.has(key) && !kept.includes(key)) kept.push(key);
  }
  return kept.slice(0, MAX_ON_SCREEN);
}

/** The grid class for a count: none for one, two side by side, else 2 x 2. */
export function gridClass(count: number): string {
  if (count <= 1) return "";
  if (count === 2) return "screen-grid-2";
  return "screen-grid-4";
}

// ── persistence ──

function readJson(key: string): unknown {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the choice lasts until the page reloads.
  }
}

export function loadOnScreen(): string[] {
  const parsed = readJson(SCREEN_STORAGE_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string").slice(0, MAX_ON_SCREEN);
}

export function loadPicked(): string | null {
  const parsed = readJson(PICKED_STORAGE_KEY);
  return typeof parsed === "string" && parsed.length > 0 ? parsed : null;
}

export interface Screen {
  /** The projects on screen, in grid order. Contains the focused one. */
  on: string[];
  toggle(key: string): void;
  remove(key: string): void;
  /** The list after switching the focus to `key`; also stored. */
  switchTo(key: string): string[];
}

/**
 * The on-screen list for the focused project `focused` (the route's). A route
 * that names a project not on screen (a link, the back button) puts it in the
 * place of the project focused before, like a switch in the picker.
 *
 * `loaded` is true once the first snapshot has arrived. From then on, stored
 * keys are always checked against `projects`, even when there are none.
 */
export function useScreen(
  projects: readonly Project[],
  focused: string | null,
  loaded: boolean = projects.length > 0,
): Screen {
  const [stored, setStored] = useState<string[]>(loadOnScreen);
  // Before the first route, the focus to replace is the last picked project:
  // a reload on another project's link switches, it does not add a cell.
  // Storage is read once, on the first render.
  const [firstPrevious] = useState<string | null>(() => loadPicked() ?? focused);
  const previous = useRef<string | null>(firstPrevious);

  useEffect(() => {
    if (focused === null) return;
    // Read the ref now: React may run the updater later, after the ref moves.
    const prev = previous.current;
    setStored((current) => (current.includes(focused) ? current : switchOnScreen(current, prev, focused)));
    previous.current = focused;
    writeJson(PICKED_STORAGE_KEY, focused);
  }, [focused]);

  useEffect(() => writeJson(SCREEN_STORAGE_KEY, stored), [stored]);

  // Before the first snapshot there are no projects to check against.
  const known = loaded ? liveOnScreen(stored, projects) : stored.slice(0, MAX_ON_SCREEN);
  let on = known;
  if (focused !== null && !on.includes(focused)) on = switchOnScreen(on, previous.current, focused);

  return {
    on,
    toggle(key) {
      setStored(toggleOnScreen(on, key));
    },
    remove(key) {
      setStored(removeFromScreen(on, key));
    },
    switchTo(key) {
      const next = switchOnScreen(on, focused, key);
      setStored(next);
      return next;
    },
  };
}

// ── summaries ──

export type MarkKind = "asking" | "building" | "review" | "merged" | "queued" | "failed";

export interface Mark {
  kind: MarkKind;
  /** The glyph: never the only signal, the word goes with it. */
  glyph: string;
  word: string;
}

/** The state mark of one builder: a glyph, a colour class and a word. */
export function builderMark(builder: Builder): Mark {
  if (builder.openQuestion !== undefined) return { kind: "asking", glyph: "?", word: "asking" };
  switch (builder.state) {
    case "running":
    case "starting":
      return { kind: "building", glyph: "●", word: builder.stalled ? "stalled" : "building" };
    case "done":
    case "reviewing":
      return { kind: "review", glyph: "◆", word: "to review" };
    case "merged":
      return { kind: "merged", glyph: "✓", word: "merged" };
    case "queued":
      return { kind: "queued", glyph: "○", word: "queued" };
    case "stopped":
      return { kind: "failed", glyph: "×", word: "stopped" };
    case "failed":
    case "discarded":
      return { kind: "failed", glyph: "×", word: builder.state };
  }
}

/** Builders a dashboard still shows: everything but merged and discarded. */
export function shownBuilders(builders: readonly Builder[], project: string): Builder[] {
  return builders.filter(
    (builder) => builder.project === project && builder.state !== "merged" && builder.state !== "discarded",
  );
}

export interface ProjectSummary {
  tasks: number;
  building: number;
  asking: number;
  review: number;
  queued: number;
  cost: number;
}

export function summarize(builders: readonly Builder[], project: string): ProjectSummary {
  const shown = shownBuilders(builders, project);
  const summary: ProjectSummary = { tasks: shown.length, building: 0, asking: 0, review: 0, queued: 0, cost: 0 };
  for (const builder of shown) {
    summary.cost += builder.costUsd;
    const kind = builderMark(builder).kind;
    if (kind === "asking") summary.asking += 1;
    else if (kind === "building") summary.building += 1;
    else if (kind === "review") summary.review += 1;
    else if (kind === "queued") summary.queued += 1;
  }
  return summary;
}

/** Builders running now, asking ones included: the picker's per-project count. */
export function runningCount(builders: readonly Builder[], project: string): number {
  return builders.filter(
    (builder) => builder.project === project && (builder.state === "running" || builder.state === "starting"),
  ).length;
}

export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** "3 tasks · $0.31", "1 task", or "idle". */
export function cellStatus(summary: ProjectSummary): string {
  if (summary.tasks === 0) return "idle";
  const parts = [`${summary.tasks} ${summary.tasks === 1 ? "task" : "tasks"}`];
  if (summary.cost > 0) parts.push(formatUsd(summary.cost));
  return parts.join(" · ");
}

/** "N min" from a span in ms: one decimal under an hour, then hours. */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, ms) / 60_000;
  if (minutes < 60) return `${minutes.toFixed(1)} min`;
  return `${(minutes / 60).toFixed(1)} h`;
}

/** How long a builder has run (running) or ran (finished). Null before a start. */
export function builderSpan(builder: Builder, now: number): number | null {
  if (builder.startedAt === undefined) return null;
  const end = builder.state === "running" || builder.state === "starting" ? now : (builder.endedAt ?? now);
  return end - builder.startedAt;
}

export function openNeeds(questions: readonly Question[], project: string): number {
  return questions.filter((question) => question.project === project && question.answer === undefined).length;
}

export interface PlanProgress {
  done: number;
  total: number;
  steps: Array<"done" | "doing" | "blocked" | "todo">;
}

/** Plan segments without dropped steps. */
export function planProgress(plan: Plan | undefined): PlanProgress | null {
  if (plan === undefined) return null;
  const steps = plan.steps
    .filter((step) => step.status !== "dropped")
    .map((step) => step.status as "done" | "doing" | "blocked" | "todo");
  return { done: steps.filter((status) => status === "done").length, total: steps.length, steps };
}
