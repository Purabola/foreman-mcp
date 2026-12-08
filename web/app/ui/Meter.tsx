export type MeterTone = "accent" | "ok" | "warn" | "err" | "info";

export interface MeterProps {
  /** 0..1, clamped. */
  value: number;
  /** Split the bar into this many cells (the plan bar). */
  segments?: number;
  tone?: MeterTone;
  /** Accessible name. Defaults to "progress". */
  label?: string;
}

export function Meter({ value, segments, tone = "accent", label }: MeterProps) {
  const clamped = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const pct = Math.round(clamped * 100);

  const a11y = {
    role: "progressbar" as const,
    "aria-valuemin": 0,
    "aria-valuemax": 100,
    "aria-valuenow": pct,
    "aria-label": label ?? "progress",
  };

  if (segments !== undefined && segments > 0) {
    const filled = Math.round(clamped * segments);
    return (
      <div className={`meter meter-segmented meter-${tone}`} {...a11y}>
        {Array.from({ length: segments }, (_, i) => (
          <span key={i} className={i < filled ? "meter-cell is-on" : "meter-cell"} />
        ))}
      </div>
    );
  }

  return (
    <div className={`meter meter-track meter-${tone}`} {...a11y}>
      <span className="meter-fill" style={{ width: `${pct}%` }} />
    </div>
  );
}
