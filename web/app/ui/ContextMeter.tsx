// Context window gauge: a thin bar of used/limit with a tick at the point
// where the agent compacts automatically, and the exact numbers as text so the
// colour is never the only signal.
import { useId } from "react";
import { formatPercent, formatTokens } from "../panes/usage/format.ts";
import "./ContextMeter.css";

export type ContextTone = "ok" | "warn" | "err";

/** ok below 70%, warn 70-89%, err from 90%. Shared by the card and the panel. */
export function contextTone(ratio: number): ContextTone {
  if (ratio >= 0.9) return "err";
  if (ratio >= 0.7) return "warn";
  return "ok";
}

/** used/limit as a 0..1 ratio, safe for a zero or missing limit. */
export function contextRatio(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(1, Math.max(0, used / limit));
}

export interface ContextMeterProps {
  used: number;
  limit: number;
  /** Token count where auto-compact happens; drawn as a tick. */
  marker?: number | null;
  /** Visible caption above the bar, and the accessible name. */
  label?: string;
  /** One row, smaller type: for tighter panels. */
  compact?: boolean;
}

export function ContextMeter({ used, limit, marker, label, compact = false }: ContextMeterProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const ratio = contextRatio(used, limit);
  const tone = contextTone(ratio);
  const text = `${formatTokens(used)} / ${formatTokens(limit)} (${formatPercent(ratio)})`;
  const markerRatio =
    marker === null || marker === undefined ? null : contextRatio(marker, limit);

  return (
    <div className={compact ? "ctx-meter is-compact" : "ctx-meter"}>
      {label !== undefined && (
        <span className="ctx-label" id={labelId}>
          {label}
        </span>
      )}
      <div
        className={`ctx-track ctx-${tone}`}
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuetext={text}
        aria-label={label === undefined ? "context used" : undefined}
        aria-labelledby={label === undefined ? undefined : labelId}
      >
        <span className="ctx-fill" style={{ width: `${ratio * 100}%` }} />
        {markerRatio !== null && markerRatio > 0 && (
          <span
            className="ctx-tick"
            style={{ left: `${markerRatio * 100}%` }}
            title={`auto-compact at ${formatTokens(marker ?? null)}`}
            aria-hidden="true"
          />
        )}
      </div>
      <span className="ctx-text">{text}</span>
    </div>
  );
}
