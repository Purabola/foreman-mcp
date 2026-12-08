import type { OpusPhase, OpusState } from "../../shared/types.ts";
import { Tag } from "./Tag.tsx";
import type { TagTone } from "./Tag.tsx";
import { Button } from "./Button.tsx";
import { Meter } from "./Meter.tsx";
import type { MeterTone } from "./Meter.tsx";
import "./OpusStrip.css";

/** The phase word shown in the tag. Plain words, no hype. */
const PHASE_WORD: Record<OpusPhase, string> = {
  offline: "offline",
  idle: "idle",
  thinking: "thinking",
  tool: "running tool",
  waiting_builders: "waiting for builders",
  reviewing: "reviewing",
  merging: "merging",
  needs_permission: "needs permission",
  asking_you: "asking you",
  error: "error",
};

const PHASE_TONE: Record<OpusPhase, TagTone> = {
  offline: "neutral",
  idle: "neutral",
  thinking: "accent",
  tool: "accent",
  waiting_builders: "info",
  reviewing: "info",
  merging: "ok",
  needs_permission: "warn",
  asking_you: "warn",
  error: "err",
};

/** Compact k/M number for tokens. */
function formatCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

/** Context warnings start at 70% used and errors at 90%. */
function contextTone(ratio: number): MeterTone {
  if (ratio >= 0.9) return "err";
  if (ratio >= 0.7) return "warn";
  return "accent";
}

/** How long the current phase has lasted: 42s, 4m, 2h 10m, 3d 4h. */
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

export interface OpusStripProps {
  opus: OpusState | undefined;
  /**
   * Route to the Opus pane for this project. Omit it to render the strip
   * without its Message button: the Opus pane has its own composer.
   */
  onOpen?: () => void;
}

/**
 * The top strip of the dashboard: one row with the Opus label, its phase, what
 * it is doing, how long it has been in that phase, tokens, speed and, when
 * `onOpen` is passed, the button to talk to it. The markup is a Panel head with
 * no body, so the row keeps the panel look at one line of height.
 */
export function OpusStrip({ opus, onOpen }: OpusStripProps) {
  const phase: OpusPhase = opus?.phase ?? "offline";
  const offline = opus === undefined || phase === "offline";
  const activity = offline ? "Not started" : (opus?.activity ?? PHASE_WORD[phase]);
  const speed = opus?.speed.recentTokPerSec ?? opus?.speed.avgTokPerSec ?? null;
  const since = opus === undefined ? 0 : Date.now() - opus.since;
  const context = opus?.context ?? null;
  const contextRatio =
    context === null || context.limit <= 0 ? 0 : Math.min(1, context.used / context.limit);
  const contextPercent = Math.round(contextRatio * 100);

  return (
    <section className="panel opus-strip">
      <div className="panel-head opus-strip-row">
        <h2 className="panel-title">Opus</h2>
        <Tag tone={PHASE_TONE[phase]}>{PHASE_WORD[phase]}</Tag>
        <span className="opus-activity" title={activity}>
          {activity}
        </span>
        <span className="opus-meta">
          {!offline && <span className="opus-meta-item">{formatSpan(since)}</span>}
          <span className="opus-meta-item">
            {opus === undefined
              ? "0 in / 0 out"
              : `${formatCount(opus.tokens.input)} in / ${formatCount(opus.tokens.output)} out`}
          </span>
          <span
            className="opus-meta-item"
            title={
              speed === null
                ? "generation speed (excludes prompt reading, tool time and waits)"
                : `${speed.toFixed(1)} tok/s generation speed (excludes prompt reading, tool time and waits)`
            }
          >
            {speed === null ? "— tok/s" : `${speed.toFixed(1)} tok/s`}
          </span>
          {context !== null && (
            <span
              className="opus-meta-item opus-context"
              title={`Context ${formatCount(context.used)} of ${formatCount(context.limit)} tokens`}
            >
              <Meter
                value={contextRatio}
                tone={contextTone(contextRatio)}
                label="Context used"
              />
              <span className="opus-context-text">
                {formatCount(context.used)} / {formatCount(context.limit)} · {contextPercent}%
              </span>
            </span>
          )}
        </span>
        {onOpen !== undefined && (
          <Button variant="primary" size="sm" onClick={onOpen}>
            {offline ? "Start Opus" : "Message Opus"}
          </Button>
        )}
      </div>
    </section>
  );
}
