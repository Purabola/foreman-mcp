// Builder table shaping: one row per builder, the sort order behind the
// header buttons, and the totals row. Pure so it can be tested without DOM.
import type { Builder } from "../../../shared/types.ts";

export type BuilderSortKey =
  | "id"
  | "title"
  | "state"
  | "input"
  | "output"
  | "cacheRead"
  | "cost"
  | "apiCost"
  | "avg"
  | "recent"
  | "modelTime";

export type SortDir = "asc" | "desc";

export interface BuilderRow {
  builder: Builder;
  input: number;
  output: number;
  cacheRead: number;
  costUsd: number;
  /** The tokens at DeepSeek API prices. null when the server did not send it. */
  apiCostUsd: number | null;
  avgTokPerSec: number | null;
  recentTokPerSec: number | null;
  modelTimeMs: number;
}

export interface BuilderTotals {
  input: number;
  output: number;
  cacheRead: number;
  costUsd: number;
  /** Sum of the rows that have one; null when none has. */
  apiCostUsd: number | null;
  modelTimeMs: number;
  avgTokPerSec: number | null;
  recentTokPerSec: number | null;
}

const NUMERIC_KEYS: readonly BuilderSortKey[] = [
  "input",
  "output",
  "cacheRead",
  "cost",
  "apiCost",
  "avg",
  "recent",
  "modelTime",
];

/** Big numbers first, text A to Z. */
export function defaultSortDir(key: BuilderSortKey): SortDir {
  return NUMERIC_KEYS.includes(key) ? "desc" : "asc";
}

/** Wall time of the builder: started until it ended or last acted. */
export function modelTimeMs(builder: Builder, now: number): number {
  if (builder.startedAt === undefined) return 0;
  const end = builder.endedAt ?? builder.lastActivityAt ?? now;
  return Math.max(0, end - builder.startedAt);
}

export function builderRows(builders: Builder[], now: number): BuilderRow[] {
  return builders.map((builder) => ({
    builder,
    input: builder.tokens.input,
    output: builder.tokens.output,
    cacheRead: builder.tokens.cacheRead,
    costUsd: builder.costUsd,
    apiCostUsd: builder.apiCostUsd ?? null,
    avgTokPerSec: builder.speed.avgTokPerSec,
    recentTokPerSec: builder.speed.recentTokPerSec,
    modelTimeMs: modelTimeMs(builder, now),
  }));
}

function sortValue(row: BuilderRow, key: BuilderSortKey): string | number | null {
  switch (key) {
    case "id":
      return row.builder.id;
    case "title":
      return row.builder.title;
    case "state":
      return row.builder.state;
    case "input":
      return row.input;
    case "output":
      return row.output;
    case "cacheRead":
      return row.cacheRead;
    case "cost":
      return row.costUsd;
    case "apiCost":
      return row.apiCostUsd;
    case "avg":
      return row.avgTokPerSec;
    case "recent":
      return row.recentTokPerSec;
    case "modelTime":
      return row.modelTimeMs;
  }
}

/** Sorted copy. Missing numbers always sink to the bottom; ties go by id. */
export function sortBuilderRows(
  rows: BuilderRow[],
  key: BuilderSortKey,
  dir: SortDir,
): BuilderRow[] {
  const factor = dir === "asc" ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const left = sortValue(a, key);
    const right = sortValue(b, key);
    if (left === null && right === null) return a.builder.id.localeCompare(b.builder.id);
    if (left === null) return 1;
    if (right === null) return -1;
    const diff =
      typeof left === "number" && typeof right === "number"
        ? left - right
        : String(left).localeCompare(String(right));
    if (diff !== 0) return factor * diff;
    return a.builder.id.localeCompare(b.builder.id);
  });
}

/**
 * Totals row. Token and cost columns are sums. The average speed is the
 * generation speed of all the builders together: every builder's generated
 * tokens over the generation time those tokens imply (`tokens / rate`), so a
 * builder that spent seconds generating weighs less than one that spent
 * minutes and parallel builders do not inflate it. A builder without a rate
 * adds neither. Recent speed is the summed rate of every builder still
 * reporting one, which is the combined rate of the builders running now.
 */
export function builderTotals(rows: BuilderRow[]): BuilderTotals {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let costUsd = 0;
  let apiCostUsd: number | null = null;
  let modelTimeMs = 0;
  let ratedOutput = 0;
  let ratedGenMs = 0;
  let recentSum = 0;
  let recentCount = 0;

  for (const row of rows) {
    input += row.input;
    output += row.output;
    cacheRead += row.cacheRead;
    costUsd += row.costUsd;
    if (row.apiCostUsd !== null) apiCostUsd = (apiCostUsd ?? 0) + row.apiCostUsd;
    modelTimeMs += row.modelTimeMs;
    if (row.avgTokPerSec !== null && row.avgTokPerSec > 0 && row.output > 0) {
      ratedOutput += row.output;
      ratedGenMs += (row.output / row.avgTokPerSec) * 1_000;
    }
    if (row.recentTokPerSec !== null) {
      recentSum += row.recentTokPerSec;
      recentCount += 1;
    }
  }

  return {
    input,
    output,
    cacheRead,
    costUsd,
    apiCostUsd,
    modelTimeMs,
    avgTokPerSec: ratedGenMs > 0 ? ratedOutput / (ratedGenMs / 1_000) : null,
    recentTokPerSec: recentCount > 0 ? recentSum : null,
  };
}

/**
 * The "≈ $X at API prices" note next to a real cost, or null when it adds
 * nothing: no estimate, or the real cost already covers it (a DeepSeek API run
 * bills about what the estimate says).
 */
export function apiPriceNote(realUsd: number, apiUsd: number | null | undefined): number | null {
  if (apiUsd === null || apiUsd === undefined || !Number.isFinite(apiUsd)) return null;
  return apiUsd > realUsd + 0.00005 ? apiUsd : null;
}
