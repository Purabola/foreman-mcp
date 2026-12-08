import type { ReactNode } from "react";

export interface StatProps {
  label: string;
  value: ReactNode;
  unit?: string;
  sub?: string;
}

/** Label, mono value, optional unit and sub line. Numbers use --font-mono. */
export function Stat({ label, value, unit, sub }: StatProps) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">
        {value}
        {unit !== undefined && <span className="stat-unit">{unit}</span>}
      </span>
      {sub !== undefined && <span className="stat-sub">{sub}</span>}
    </div>
  );
}
