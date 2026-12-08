import type { Builder, TaskState } from "../../shared/types.ts";
import { buildHash } from "../router.ts";
import { ActionRow, LiveStatusLine, useLiveNow } from "./ActionRow.tsx";
import { Tag } from "./Tag.tsx";
import type { TagTone } from "./Tag.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { contextRatio, contextTone } from "./ContextMeter.tsx";
import { IconAlert } from "./icons.tsx";

const STATE_TONE: Record<TaskState, TagTone> = {
  queued: "neutral",
  starting: "info",
  running: "accent",
  done: "ok",
  merged: "ok",
  discarded: "neutral",
  stopped: "warn",
  failed: "err",
};

function dotStatus(builder: Builder): "running" | "ok" | "error" | "waiting" {
  if (builder.stalled) return "error";
  switch (builder.state) {
    case "running":
    case "starting":
      return "running";
    case "queued":
    case "stopped":
      return "waiting";
    case "done":
    case "merged":
    case "discarded":
      return "ok";
    case "failed":
      return "error";
  }
}

function formatCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

function formatSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function elapsedLabel(builder: Builder): string {
  if (builder.startedAt === undefined) {
    if (builder.state !== "queued") return "not started";
    return builder.waitingReason === undefined ? "queued" : `queued: ${builder.waitingReason}`;
  }
  const end = builder.endedAt ?? Date.now();
  return formatSpan(end - builder.startedAt);
}

export interface BuilderCardProps {
  builder: Builder;
  /** Route to this builder's detail page. */
  onOpen(): void;
}

/**
 * One builder in the dashboard grid. The card is a plain article: the title is
 * the link, so the card holds no nested interactive elements.
 */
export function BuilderCard({ builder, onOpen }: BuilderCardProps) {
  const tokens = builder.tokens.input + builder.tokens.output;
  const speed = builder.speed.avgTokPerSec ?? builder.speed.recentTokPerSec;
  const recent = builder.recent.slice(-2);
  const href = buildHash({ kind: "builder", project: builder.project, taskId: builder.id });
  const context = builder.context;
  const contextPct =
    context === undefined ? null : Math.round(contextRatio(context.used, context.limit) * 100);
  const contextToneClass =
    context === undefined ? null : contextTone(contextRatio(context.used, context.limit));
  const liveNow = useLiveNow(builder.live !== null);

  return (
    <article className="builder-card">
      <header className="builder-head">
        <StatusDot status={dotStatus(builder)} label={builder.state} />
        <span className="builder-id">{builder.id}</span>
        <a
          className="builder-title"
          href={href}
          title={builder.title}
          onClick={(event) => {
            event.preventDefault();
            onOpen();
          }}
        >
          {builder.title}
        </a>
      </header>

      <div className="builder-meta">
        <Tag tone={STATE_TONE[builder.state]}>{builder.state}</Tag>
        {builder.stalled && (
          <Tag tone="err">
            <IconAlert size={12} />
            Stalled
          </Tag>
        )}
        <span className="builder-elapsed">{elapsedLabel(builder)}</span>
      </div>

      {builder.openQuestion !== undefined ? (
        <p className="builder-asking">Asking: {builder.openQuestion.text}</p>
      ) : (
        <div className="builder-actions">
          {recent.map((action) => (
            <ActionRow key={action.id} action={action} maxLines={2} />
          ))}
        </div>
      )}

      {builder.live !== null && (
        <LiveStatusLine live={builder.live} now={liveNow} className="builder-live" />
      )}

      <footer className="builder-footer">
        <span>{formatCount(tokens)} tok</span>
        <span aria-hidden="true">·</span>
        <span>${builder.costUsd.toFixed(3)}</span>
        <span aria-hidden="true">·</span>
        <span
          title={
            speed === null
              ? "generation speed (excludes prompt reading, tool time and waits)"
              : `${speed.toFixed(1)} tok/s generation speed (excludes prompt reading, tool time and waits)`
          }
        >
          {speed === null ? "— tok/s" : `${speed.toFixed(1)} tok/s`}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {builder.files.length} {builder.files.length === 1 ? "file" : "files"}
        </span>
        {context !== undefined && contextPct !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span
              className={`builder-ctx is-${contextToneClass}`}
              title={`${context.used.toLocaleString("en-US")} / ${context.limit.toLocaleString(
                "en-US",
              )} context tokens`}
            >
              ctx {contextPct}%
            </span>
          </>
        )}
      </footer>
    </article>
  );
}
