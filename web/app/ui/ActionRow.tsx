import { useState } from "react";
import type { Action, ActionKind, Actor } from "../../shared/types.ts";
import type { TagTone } from "./Tag.tsx";
import { Tag } from "./Tag.tsx";
import { StatusDot } from "./StatusDot.tsx";

/** The short mono tag per kind, from docs/web-conventions.md. */
export const ACTION_TAGS: Record<ActionKind, string> = {
  command: "CMD",
  read: "READ",
  edit: "EDIT",
  write: "WRITE",
  search: "FIND",
  web: "WEB",
  tool: "TOOL",
  spec: "SPEC",
  question: "ASK",
  answer: "ANSWER",
  reply: "REPLY",
  note: "NOTE",
  progress: "PROG",
  done: "DONE",
  review: "REVIEW",
  merge: "MERGE",
  discard: "DISCARD",
  stop: "STOP",
  message: "MSG",
  text: "TEXT",
  thinking: "THINK",
  permission: "PERM",
  error: "ERR",
};

/** The tag tone per kind. Colour never carries meaning alone: the tag does. */
export const ACTION_TONES: Record<ActionKind, TagTone> = {
  command: "neutral",
  read: "neutral",
  edit: "neutral",
  write: "neutral",
  search: "neutral",
  web: "neutral",
  tool: "neutral",
  spec: "accent",
  question: "accent",
  answer: "ok",
  reply: "neutral",
  note: "neutral",
  progress: "neutral",
  done: "ok",
  review: "info",
  merge: "ok",
  discard: "err",
  stop: "warn",
  message: "neutral",
  text: "neutral",
  thinking: "neutral",
  permission: "warn",
  error: "err",
};

export interface ActionRowProps {
  action: Action;
  /** Lines of output before the "show more" button. 2 in cards, 8 in timelines. */
  maxLines?: number;
  /** Show the actor label (for mixed timelines). */
  showActor?: boolean;
}

function actorLabel(actor: Actor): string {
  if (actor === "you" || actor === "opus" || actor === "foreman") return actor;
  return `builder ${actor.slice("builder:".length)}`;
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

function formatTime(at: number): string {
  const d = new Date(at);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${two(total % 60)}s`;
}

function clipOutput(text: string, maxLines: number): { visible: string; hidden: string } {
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return { visible: text, hidden: "" };
  return {
    visible: lines.slice(0, maxLines).join("\n"),
    hidden: lines.slice(maxLines).join("\n"),
  };
}

/**
 * One row in any timeline: status dot, kind tag, mono title, time, then the
 * clipped output under the ⎿ marker. This is the only renderer of Action.
 */
export function ActionRow({ action, maxLines = 2, showActor = false }: ActionRowProps) {
  const [expanded, setExpanded] = useState(false);
  const output = action.output;
  const clip = output !== undefined ? clipOutput(output, maxLines) : { visible: "", hidden: "" };
  const canExpand = clip.hidden.length > 0;

  return (
    <div className={`action-row${action.kind === "thinking" ? " is-thinking" : ""}`}>
      <div className="action-head">
        <StatusDot status={action.status} />
        <Tag tone={ACTION_TONES[action.kind]}>{ACTION_TAGS[action.kind]}</Tag>
        <span className="action-title" title={action.title}>
          {action.title}
        </span>
        {showActor && <Tag tone="neutral">{actorLabel(action.actor)}</Tag>}
        <span className="action-meta">
          <time className="action-time" dateTime={new Date(action.at).toISOString()}>
            {formatTime(action.at)}
          </time>
          {action.durationMs !== undefined && (
            <span className="action-duration">{formatDuration(action.durationMs)}</span>
          )}
        </span>
      </div>
      {output !== undefined && output.length > 0 && (
        <div className="action-output">
          <span className="action-arrow" aria-hidden="true">
            ⎿
          </span>
          <div className="action-output-body">
            <div
              className={
                action.status === "error"
                  ? "action-output-text is-error"
                  : "action-output-text"
              }
            >
              {expanded ? output : clip.visible}
            </div>
            {canExpand && (
              <button
                type="button"
                className="action-more"
                aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? "show less" : "show more"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
