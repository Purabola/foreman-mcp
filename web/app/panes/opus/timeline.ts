// Pure helpers for the Opus conversation: merging the live action stream with
// the history fetched on open, and grouping tool rows between messages.
import type { Action, OpusPhase, OpusState } from "../../../shared/types.ts";

export type TimelineBlock =
  | { kind: "you"; action: Action }
  | { kind: "opus"; action: Action }
  | { kind: "tools"; actions: Action[] };

const RUNNING_PHASES: ReadonlySet<OpusPhase> = new Set([
  "thinking",
  "tool",
  "waiting_builders",
  "reviewing",
  "merging",
  "needs_permission",
]);

/** A turn is open while Opus is working, not while it waits for you. */
export function isTurnRunning(opus: OpusState | undefined): boolean {
  return opus !== undefined && RUNNING_PHASES.has(opus.phase);
}

/** The pane only shows Opus's own work: Opus and you, never builder rows. */
export function conversationActions(actions: Action[]): Action[] {
  return actions.filter(
    (action) =>
      (action.actor === "opus" || action.actor === "you") && action.kind !== "permission",
  );
}

/**
 * Merge action lists, dedupe by id and sort oldest first. A later list wins
 * for the same id, so live rows replace their fetched copy.
 */
export function mergeActions(...lists: ReadonlyArray<readonly Action[]>): Action[] {
  const byId = new Map<string, Action>();
  for (const list of lists) {
    for (const action of list) byId.set(action.id, action);
  }
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

/** Chat messages stay whole; every other row joins the run of tool rows. */
export function groupTimeline(actions: Action[]): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];

  for (const action of actions) {
    const isConversation = action.kind === "message" || action.kind === "text";
    if (isConversation && (action.actor === "opus" || action.actor === "you")) {
      blocks.push({ kind: action.actor === "you" ? "you" : "opus", action });
      continue;
    }

    const previous = blocks[blocks.length - 1];
    if (previous !== undefined && previous.kind === "tools") {
      blocks[blocks.length - 1] = { kind: "tools", actions: [...previous.actions, action] };
    } else {
      blocks.push({ kind: "tools", actions: [action] });
    }
  }

  return blocks;
}
