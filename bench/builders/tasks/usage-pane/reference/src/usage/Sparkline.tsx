import type { Run } from "../types";
import { fmtCost, fmtDay } from "./format";

const W = 600;
const H = 64;
const PAD = 4;
const DAY_MS = 86_400_000;

/** Every UTC day from the first to the last run, inclusive, as "YYYY-MM-DD". */
function dayRange(rows: Run[]): string[] {
  let min = rows[0].startedAt.slice(0, 10);
  let max = min;
  for (const r of rows) {
    const d = r.startedAt.slice(0, 10);
    if (d < min) min = d;
    if (d > max) max = d;
  }
  const out: string[] = [];
  for (let t = Date.parse(`${min}T00:00:00Z`); t <= Date.parse(`${max}T00:00:00Z`); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export function Sparkline({ rows, allModels }: { rows: Run[]; allModels: string[] }) {
  const days = dayRange(rows);
  const index = new Map(days.map((d, i) => [d, i]));
  const perModel = new Map<string, number[]>();
  const totals = new Map<string, number>();
  for (const r of rows) {
    if (!perModel.has(r.model)) perModel.set(r.model, days.map(() => 0));
    perModel.get(r.model)![index.get(r.startedAt.slice(0, 10))!] += r.costUsd;
    totals.set(r.model, (totals.get(r.model) ?? 0) + r.costUsd);
  }
  const peak = Math.max(0.001, ...[...perModel.values()].flat());
  const x = (i: number) => (days.length === 1 ? W / 2 : (i * W) / (days.length - 1));
  const y = (v: number) => PAD + (H - 2 * PAD) * (1 - v / peak);
  const shown = allModels.filter((m) => perModel.has(m));
  const colour = (m: string) => `var(--series-${(allModels.indexOf(m) % 3) + 1})`;

  return (
    <figure className="usage-chart" data-testid="usage-chart">
      <div className="usage-chart__head">
        <figcaption>Cost per day by model, UTC</figcaption>
        <span className="usage-chart__peak" data-testid="spark-peak">
          Peak {fmtCost(peak)} / day
        </span>
      </div>
      <svg
        className="usage-chart__svg"
        data-testid="usage-sparkline"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="Cost per day per model"
      >
        <line className="usage-chart__base" x1="0" x2={W} y1={H - PAD} y2={H - PAD} />
        {shown.map((m) => {
          const d = perModel
            .get(m)!
            .map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`)
            .join(" ");
          return <path key={m} data-testid="spark-line" data-model={m} d={d} stroke={colour(m)} />;
        })}
      </svg>
      <div className="usage-chart__axis" aria-hidden="true">
        <span>{fmtDay(days[0])}</span>
        <span>{fmtDay(days[days.length - 1])}</span>
      </div>
      <ul className="usage-legend" data-testid="usage-legend">
        {shown.map((m) => (
          <li key={m} data-testid="legend-item" data-model={m}>
            <span className="usage-legend__swatch" style={{ background: colour(m) }} aria-hidden="true" />
            <span className="usage-legend__model">{m}</span>
            <span className="usage-legend__sum">{fmtCost(totals.get(m)!)}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}
