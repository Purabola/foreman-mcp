import { useEffect, useState } from "react";
import type { Action, ActionKind, Actor, BuilderLive } from "../../shared/types.ts";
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

/** Whole seconds for a never-ending thought/live counter. */
function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${two(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${two(minutes % 60)}m`;
}

/** Streamed tool input: B under a kilobyte, KB above it. */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  return `${Math.round(bytes / 1024)} KB`;
}

/**
 * The one-line live status both the card and the detail show. The server sends
 * the phase and its `since`; the browser counts the seconds itself.
 */
export function liveStatusText(live: BuilderLive, now: number): string {
  const elapsed = formatElapsed(now - live.since);
  if (live.phase === "thinking") return `Thinking · ${elapsed}`;
  const tool = live.tool ?? "tool";
  if (live.phase === "writing") {
    const size = live.bytes === undefined ? "" : ` · ${formatBytes(live.bytes)}`;
    return `Writing ${tool}${size} · ${elapsed}`;
  }
  return live.title
    ? `Waiting for output · ${tool} ${live.title} · ${elapsed}`
    : `Waiting for output · ${tool} · ${elapsed}`;
}

export interface LiveStatusLineProps {
  live: BuilderLive;
  now: number;
  className?: string;
}

/**
 * The live line for a running builder: accent dot, then "Thinking · 4s" or
 * "Waiting for output · shell npm test · 12s". `now` comes from the caller's
 * one-second clock; the server sends `since` only when the phase changes.
 */
export function LiveStatusLine({ live, now, className }: LiveStatusLineProps) {
  return (
    <div className={`live-line${className ? ` ${className}` : ""}`}>
      <StatusDot status="running" label="live" />
      <span className="live-line-text">{liveStatusText(live, now)}</span>
    </div>
  );
}

/** A one-second clock, running only while `active` is true. */
export function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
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

  // A finished reasoning part: a collapsed "Thought for 7s" row, expandable
  // when the model left text. An empty thought has no expander at all.
  if (action.kind === "thinking" && action.durationMs !== undefined) {
    const label = `Thought for ${formatElapsed(action.durationMs)}`;
    const body = output !== undefined && output.length > 0 ? output : null;
    const head = (
      <>
        <StatusDot status={action.status} />
        <Tag tone={ACTION_TONES.thinking}>{ACTION_TAGS.thinking}</Tag>
        <span className="action-title" title={label}>
          {label}
        </span>
        {showActor && <Tag tone="neutral">{actorLabel(action.actor)}</Tag>}
        <span className="action-meta">
          <time className="action-time" dateTime={new Date(action.at).toISOString()}>
            {formatTime(action.at)}
          </time>
          {body !== null && (
            <span className="action-thought-toggle">{expanded ? "hide" : "show"}</span>
          )}
        </span>
      </>
    );
    return (
      <div className="action-row is-thinking is-thought">
        {body !== null ? (
          <button
            type="button"
            className="action-head action-thought-head"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {head}
          </button>
        ) : (
          <div className="action-head">{head}</div>
        )}
        {body !== null && expanded && <div className="action-thought-text">{body}</div>}
      </div>
    );
  }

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
