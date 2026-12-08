// Pure helpers for the Talk pane: kind groups, URL filters, merge and grouping.
// Nothing here touches React or the network, so every rule is testable alone.
import type { Action, ActionKind, Actor } from "../../../shared/types.ts";

// ── kind groups ──

export type KindGroup = "conversation" | "commands" | "files" | "other";

/** Chip order, left to right. */
export const KIND_GROUPS: readonly KindGroup[] = ["conversation", "commands", "files", "other"];

export const KIND_GROUP_LABEL: Record<KindGroup, string> = {
  conversation: "Conversation",
  commands: "Commands",
  files: "Files",
  other: "Other",
};

export const KIND_GROUP_OF: Record<ActionKind, KindGroup> = {
  spec: "conversation",
  question: "conversation",
  answer: "conversation",
  reply: "conversation",
  note: "conversation",
  message: "conversation",
  review: "conversation",
  merge: "conversation",
  discard: "conversation",
  stop: "conversation",
  done: "conversation",
  progress: "conversation",
  permission: "conversation",
  command: "commands",
  read: "files",
  edit: "files",
  write: "files",
  search: "files",
  web: "other",
  tool: "other",
  text: "other",
  thinking: "other",
  error: "other",
};

/** Conversation kinds that read as a message block, not a one-line row. */
export const MESSAGE_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "spec",
  "question",
  "answer",
  "reply",
  "note",
  "message",
]);

/**
 * The view a fresh Talk pane opens with: conversation only, because the tool
 * rows of every builder would otherwise drown the messages.
 */
export const DEFAULT_GROUPS: readonly KindGroup[] = ["conversation"];

export function isKindGroup(value: string): value is KindGroup {
  return (KIND_GROUPS as readonly string[]).includes(value);
}

function normalizeGroups(groups: readonly KindGroup[]): KindGroup[] {
  const wanted = new Set(groups);
  return KIND_GROUPS.filter((group) => wanted.has(group));
}

function sameGroups(a: readonly KindGroup[], b: readonly KindGroup[]): boolean {
  return a.length === b.length && a.every((group, index) => group === b[index]);
}

// ── filters and the URL query ──

export interface TalkFilters {
  /** null means "All". */
  actor: Actor | null;
  groups: KindGroup[];
}

/**
 * Read ?actor=&kinds= from a location.search string. A missing kinds param
 * means the default view; an empty `kinds=` means no kind group at all.
 */
export function parseTalkFilters(search: string): TalkFilters {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(raw);

  const actorRaw = params.get("actor");
  const actor: Actor | null = actorRaw === null || actorRaw.length === 0 ? null : (actorRaw as Actor);

  const kindsRaw = params.get("kinds");
  const groups: KindGroup[] =
    kindsRaw === null
      ? [...DEFAULT_GROUPS]
      : normalizeGroups(kindsRaw.split(",").filter(isKindGroup));

  return { actor, groups };
}

/** Canonical query string for the filters. Defaults are left out. */
export function talkFilterSearch(filters: TalkFilters): string {
  const params = new URLSearchParams();
  if (filters.actor !== null) params.set("actor", filters.actor);
  const groups = normalizeGroups(filters.groups);
  if (!sameGroups(groups, DEFAULT_GROUPS)) params.set("kinds", groups.join(","));
  return params.toString();
}

export function filterActions(actions: readonly Action[], filters: TalkFilters): Action[] {
  return actions.filter(
    (action) =>
      (filters.actor === null || action.actor === filters.actor) &&
      filters.groups.includes(KIND_GROUP_OF[action.kind]),
  );
}

// ── history plus live actions ──

/**
 * Union of a fetched page range and the live store actions, deduped by id and
 * oldest first. The live copy wins: its status is the fresher one.
 */
export function mergeActions(history: readonly Action[], live: readonly Action[]): Action[] {
  const byId = new Map<string, Action>();
  for (const action of history) byId.set(action.id, action);
  for (const action of live) byId.set(action.id, action);
  return [...byId.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ── grouping ──

export const GROUP_GAP_MS = 60_000;

export interface ActionGroup {
  actor: Actor;
  /** Local calendar day as YYYY-MM-DD; the day divider reads it. */
  day: string;
  items: Action[];
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

export function dayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * Consecutive actions of the same actor within `gapMs` share one group. An
 * actor change, a longer pause or a new calendar day starts the next group.
 */
export function groupActions(
  actions: readonly Action[],
  gapMs: number = GROUP_GAP_MS,
): ActionGroup[] {
  const groups: ActionGroup[] = [];
  for (const action of actions) {
    const day = dayKey(action.at);
    const current = groups[groups.length - 1];
    const previous = current === undefined ? undefined : current.items[current.items.length - 1];
    if (
      current !== undefined &&
      previous !== undefined &&
      current.actor === action.actor &&
      current.day === day &&
      action.at - previous.at <= gapMs
    ) {
      current.items.push(action);
    } else {
      groups.push({ actor: action.actor, day, items: [action] });
    }
  }
  return groups;
}
