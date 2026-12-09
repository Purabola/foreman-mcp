// Pure helpers for the Opus conversation: merging the live action stream with
// the history fetched on open, and grouping tool rows between messages.
import type { Action, OpusPhase, OpusState } from "../../../shared/types.ts";

export type TimelineBlock =
  | { kind: "you"; action: Action }
  | { kind: "opus"; action: Action }
  | { kind: "thought"; action: Action }
  | { kind: "thoughts"; actions: Action[] }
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

/** Ids of actions the server's own Opus sessions produced. */
const OPUS_SESSION_PREFIX = "opus:";

/**
 * The pane shows Opus's own work and your messages, never builder rows. Opus
 * rows are kept only when they come from a session this server ran: those ids
 * start with `opus:` (see parse/claude.ts). Rows parsed from the foreman log
 * carry the same actor but are history from other sessions, so they stay out
 * unless `includeForeign` asks for them.
 */
export function conversationActions(actions: Action[], includeForeign = false): Action[] {
  return actions.filter((action) => {
    if (action.kind === "permission") return false;
    if (action.actor === "you") return true;
    if (action.actor !== "opus") return false;
    return includeForeign || action.id.startsWith(OPUS_SESSION_PREFIX);
  });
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
    // A finished thought stands on its own: inside a collapsed tool group the
    // reasoning would stay invisible, which is the complaint this fixes.
    // Consecutive thoughts, with nothing visible between them, fold into one
    // row that expands to the individual rows: a long run of "Thought for 1s"
    // would otherwise bury the message around it.
    if (action.kind === "thinking") {
      const previous = blocks[blocks.length - 1];
      if (previous !== undefined && previous.kind === "thought") {
        blocks[blocks.length - 1] = { kind: "thoughts", actions: [previous.action, action] };
        continue;
      }
      if (previous !== undefined && previous.kind === "thoughts") {
        blocks[blocks.length - 1] = { kind: "thoughts", actions: [...previous.actions, action] };
        continue;
      }
      blocks.push({ kind: "thought", action });
      continue;
    }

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
