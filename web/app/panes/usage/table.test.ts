import { describe, expect, it } from "vitest";
import type { Builder, Tokens } from "../../../shared/types.ts";
import { apiPriceNote, builderRows, builderTotals, defaultSortDir, sortBuilderRows } from "./table.ts";

const tokens = (
  input: number,
  output: number,
  cacheRead: number,
): Tokens => ({ input, output, reasoning: 0, cacheRead, cacheWrite: 0 });

interface MakeBuilder {
  id: string;
  title?: string;
  costUsd?: number;
  apiCostUsd?: number;
  tokens?: Tokens;
  avgTokPerSec?: number | null;
  recentTokPerSec?: number | null;
  startedAt?: number;
  lastActivityAt?: number;
}

function makeBuilder(input: MakeBuilder): Builder {
  return {
    id: input.id,
    project: "a1b2c3d4e5f6",
    title: input.title ?? `Task ${input.id}`,
    mode: "build",
    state: "running",
    stalled: false,
    dependsOn: [],
    files: [],
    createdAt: 0,
    startedAt: input.startedAt ?? 0,
    lastActivityAt: input.lastActivityAt ?? 0,
    tokens: input.tokens ?? tokens(0, 0, 0),
    costUsd: input.costUsd ?? 0,
    ...(input.apiCostUsd === undefined ? {} : { apiCostUsd: input.apiCostUsd }),
    speed: {
      avgTokPerSec: input.avgTokPerSec ?? null,
      recentTokPerSec: input.recentTokPerSec ?? null,
    },
    recent: [],
    live: null,
    artifacts: [],
  };
}

const builders: Builder[] = [
  makeBuilder({ id: "tm3", costUsd: 0.01, tokens: tokens(10, 100, 1_000), avgTokPerSec: null }),
  makeBuilder({ id: "tm1", costUsd: 0.05, tokens: tokens(50, 300, 5_000), avgTokPerSec: 30 }),
  makeBuilder({ id: "tm2", costUsd: 0.02, tokens: tokens(30, 200, 2_000), avgTokPerSec: 20 }),
];

describe("defaultSortDir", () => {
  it("puts big numbers first and text A to Z", () => {
    expect(defaultSortDir("cost")).toBe("desc");
    expect(defaultSortDir("modelTime")).toBe("desc");
    expect(defaultSortDir("id")).toBe("asc");
    expect(defaultSortDir("title")).toBe("asc");
  });
});

describe("sortBuilderRows", () => {
  const rows = builderRows(builders, 0);

  it("sorts by cost, descending then ascending", () => {
    expect(sortBuilderRows(rows, "cost", "desc").map((row) => row.builder.id)).toEqual([
      "tm1",
      "tm2",
      "tm3",
    ]);
    expect(sortBuilderRows(rows, "cost", "asc").map((row) => row.builder.id)).toEqual([
      "tm3",
      "tm2",
      "tm1",
    ]);
  });

  it("sorts text columns alphabetically", () => {
    expect(sortBuilderRows(rows, "id", "asc").map((row) => row.builder.id)).toEqual([
      "tm1",
      "tm2",
      "tm3",
    ]);
    expect(sortBuilderRows(rows, "id", "desc").map((row) => row.builder.id)).toEqual([
      "tm3",
      "tm2",
      "tm1",
    ]);
  });

  it("keeps missing speeds at the bottom in both directions", () => {
    expect(sortBuilderRows(rows, "avg", "desc").map((row) => row.builder.id)).toEqual([
      "tm1",
      "tm2",
      "tm3",
    ]);
    expect(sortBuilderRows(rows, "avg", "asc").map((row) => row.builder.id)).toEqual([
      "tm2",
      "tm1",
      "tm3",
    ]);
  });

  it("does not mutate the input list", () => {
    const before = rows.map((row) => row.builder.id);
    sortBuilderRows(rows, "cost", "asc");
    expect(rows.map((row) => row.builder.id)).toEqual(before);
  });
});

describe("builderTotals", () => {
  it("sums token and cost columns", () => {
    const totals = builderTotals(builderRows(builders, 0));
    expect(totals.input).toBe(90);
    expect(totals.output).toBe(600);
    expect(totals.cacheRead).toBe(8_000);
    expect(totals.costUsd).toBeCloseTo(0.08, 10);
  });

  it("weights the generation speed by the tokens each builder generated", () => {
    // tm1 made 100 tokens at 50 tok/s (2 s of generation) and tm2 300 at 25 tok/s
    // (12 s): together 400 tokens in 14 s. A builder without a rate adds nothing.
    const rows = builderRows(
      [
        makeBuilder({ id: "tm1", tokens: tokens(0, 100, 0), startedAt: 0, lastActivityAt: 10_000, avgTokPerSec: 50 }),
        makeBuilder({ id: "tm2", tokens: tokens(0, 300, 0), startedAt: 0, lastActivityAt: 30_000, avgTokPerSec: 25 }),
        makeBuilder({ id: "tm3", tokens: tokens(0, 900, 0), startedAt: 0, lastActivityAt: 40_000 }),
      ],
      0,
    );
    const totals = builderTotals(rows);
    expect(totals.modelTimeMs).toBe(80_000);
    expect(totals.avgTokPerSec).toBeCloseTo(400 / 14, 10);
  });

  it("sums recent speeds and leaves both rates empty without data", () => {
    const live = builderTotals(
      builderRows(
        [
          makeBuilder({ id: "tm1", recentTokPerSec: 40 }),
          makeBuilder({ id: "tm2", recentTokPerSec: 20.5 }),
          makeBuilder({ id: "tm3", recentTokPerSec: null }),
        ],
        0,
      ),
    );
    expect(live.recentTokPerSec).toBe(60.5);

    const idle = builderTotals(builderRows([makeBuilder({ id: "tm4", startedAt: undefined })], 0));
    expect(idle.avgTokPerSec).toBeNull();
    expect(idle.recentTokPerSec).toBeNull();
    expect(idle.modelTimeMs).toBe(0);
  });
});

describe("API-price column", () => {
  const priced = [
    makeBuilder({ id: "g1", costUsd: 0, apiCostUsd: 0.2 }),
    makeBuilder({ id: "g2", costUsd: 0, apiCostUsd: 0.05 }),
    makeBuilder({ id: "old" }),
  ];
  const rows = builderRows(priced, 0);

  it("carries the estimate, null when the server sent none", () => {
    expect(rows.map((row) => row.apiCostUsd)).toEqual([0.2, 0.05, null]);
  });

  it("sorts by it with the missing one last in both directions", () => {
    expect(sortBuilderRows(rows, "apiCost", "desc").map((row) => row.builder.id)).toEqual(["g1", "g2", "old"]);
    expect(sortBuilderRows(rows, "apiCost", "asc").map((row) => row.builder.id)).toEqual(["g2", "g1", "old"]);
    expect(defaultSortDir("apiCost")).toBe("desc");
  });

  it("totals the rows that have one, null when none does", () => {
    expect(builderTotals(rows).apiCostUsd).toBeCloseTo(0.25, 12);
    expect(builderTotals(builderRows([makeBuilder({ id: "old" })], 0)).apiCostUsd).toBeNull();
  });

  it("notes the estimate only when the real cost does not already cover it", () => {
    expect(apiPriceNote(0, 0.2)).toBe(0.2);
    expect(apiPriceNote(0.2, 0.2)).toBeNull();
    expect(apiPriceNote(0.5, 0.2)).toBeNull();
    expect(apiPriceNote(0, 0)).toBeNull();
    expect(apiPriceNote(0, undefined)).toBeNull();
    expect(apiPriceNote(0, null)).toBeNull();
  });
});
