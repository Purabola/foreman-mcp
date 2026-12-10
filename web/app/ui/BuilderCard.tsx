import { useLayoutEffect, useRef, useState } from "react";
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
  reviewing: "info",
  done: "ok",
  merged: "ok",
  discarded: "neutral",
  stopped: "warn",
  failed: "err",
};

/** Lines of tool output a card shows before it is cut with an ellipsis. */
export const CARD_OUTPUT_LINES = 3;
/** Longest line a card shows; the rest of the line is cut. */
export const CARD_OUTPUT_CHARS = 180;

/**
 * Clip one action's output for a card: a few lines, each line short enough to
 * wrap inside the card width, with an ellipsis where text was dropped. The
 * full output stays on the builder detail page.
 */
export function cardOutput(
  output: string | undefined,
  maxLines = CARD_OUTPUT_LINES,
): string | undefined {
  if (output === undefined) return undefined;
  const lines = output.split(/\r?\n/);
  let dropped = lines.length > maxLines;
  const kept = lines.slice(0, maxLines).map((line) => {
    if (line.length <= CARD_OUTPUT_CHARS) return line;
    dropped = true;
    return `${line.slice(0, CARD_OUTPUT_CHARS - 1)}…`;
  });
  if (!dropped) return output;
  const last = kept[kept.length - 1] ?? "";
  if (!last.endsWith("…")) kept[kept.length - 1] = `${last}…`;
  return kept.join("\n");
}

function dotStatus(builder: Builder): "running" | "ok" | "error" | "waiting" {
  if (builder.stalled) return "error";
  switch (builder.state) {
    case "running":
    case "starting":
    case "reviewing":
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

/** The measurements a scroll box reports. */
export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/**
 * True when the box is scrolled to its last line. The rule for the card's
 * activity list: follow new lines while this is true, stop as soon as the
 * reader scrolls up, and follow again once they scroll back to the bottom.
 */
export function isAtBottom(metrics: ScrollMetrics, slack = 8): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < slack;
}

export interface BuilderCardProps {
  builder: Builder;
  /**
   * Fixed card height in px, the grid cell height. Every card in a grid gets
   * the same value; without it the grid row decides.
   */
  height?: number;
  /** Route to this builder's detail page. */
  onOpen(): void;
}

/** Below this cell height the footer gives its room to the activity list. */
const COMPACT_CARD_PX = 240;
/** Below this the activity list cannot show a whole row, so it stays hidden. */
const TIGHT_CARD_PX = 180;

/**
 * One builder in the dashboard grid. The card is a plain article: the title is
 * the link, so the card holds no nested interactive elements. Its height is
 * fixed, so a long tool output can never stretch it: the activity list scrolls
 * inside the card and follows new lines until the reader scrolls up.
 */
export function BuilderCard({ builder, height, onOpen }: BuilderCardProps) {
  const tokens = builder.tokens.input + builder.tokens.output;
  const speed = builder.speed.avgTokPerSec ?? builder.speed.recentTokPerSec;
  // The Go plan bills $0; show what the tokens would cost on the API.
  const apiNote =
    builder.apiCostUsd !== undefined && builder.apiCostUsd > builder.costUsd + 0.00005
      ? builder.apiCostUsd
      : null;
  const recent = builder.recent;
  const href = buildHash({ kind: "builder", project: builder.project, taskId: builder.id });
  const context = builder.context;
  const contextPct =
    context === undefined ? null : Math.round(contextRatio(context.used, context.limit) * 100);
  const contextToneClass =
    context === undefined ? null : contextTone(contextRatio(context.used, context.limit));
  const liveNow = useLiveNow(builder.live !== null);
  const compact = height !== undefined && height < COMPACT_CARD_PX;
  const tight = height !== undefined && height < TIGHT_CARD_PX;
  const outputLines = compact ? 1 : CARD_OUTPUT_LINES;
  const cardClass = tight
    ? "builder-card is-compact is-tight"
    : compact
      ? "builder-card is-compact"
      : "builder-card";

  // The activity list follows the newest line, and stops following as soon as
  // the reader scrolls away from the bottom.
  const listRef = useRef<HTMLDivElement | null>(null);
  const [pinned, setPinned] = useState(true);
  const lastId = recent[recent.length - 1]?.id ?? "";

  useLayoutEffect(() => {
    const node = listRef.current;
    if (node === null || !pinned) return;
    node.scrollTop = node.scrollHeight;
  }, [lastId, recent.length, pinned]);

  const onListScroll = () => {
    const node = listRef.current;
    if (node === null) return;
    setPinned(isAtBottom(node));
  };

  return (
    <article
      className={cardClass}
      style={height === undefined ? undefined : { height: `${height}px` }}
    >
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
        {builder.route !== undefined && (
          <span title={`${builder.route === "go" ? "Billed to the OpenCode Go plan" : builder.route === "ember" ? "Muse Ember 1.1, billed to your Meta API key" : "Billed to your DeepSeek API key"}${builder.effort ? `; reasoning effort ${builder.effort}` : ""}`}>
            <Tag tone="neutral">{builder.route === "go" ? "Go" : builder.route === "ember" ? "Ember" : "DeepSeek API"}{builder.effort ? ` · ${builder.effort}` : ""}</Tag>
          </span>
        )}
        {builder.route === undefined && builder.effort && (
          <span title={`Reasoning effort ${builder.effort}`}><Tag tone="neutral">{builder.effort}</Tag></span>
        )}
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
        <div className="builder-actions" ref={listRef} onScroll={onListScroll}>
          {recent.map((action) => (
            <ActionRow
              key={action.id}
              action={{ ...action, output: cardOutput(action.output, outputLines) }}
              maxLines={outputLines}
            />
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
        {apiNote !== null && (
          <span title="what these tokens would cost on the DeepSeek API (off-peak; peak hours cost 2x)">
            ≈ ${apiNote.toFixed(3)} at API prices
          </span>
        )}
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
