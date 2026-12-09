import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { Builder } from "../../shared/types.ts";
import { BuilderCard } from "./BuilderCard.tsx";

afterEach(() => {
  cleanup();
});

function builder(overrides: Partial<Builder>): Builder {
  return {
    id: "tm9",
    project: "a1b2c3d4e5f6",
    title: "Task tm9",
    mode: "build",
    state: "done",
    stalled: false,
    dependsOn: [],
    files: [],
    createdAt: 0,
    tokens: { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    recent: [],
    live: null,
    artifacts: [],
    ...overrides,
  };
}

describe("BuilderCard API-equivalent cost", () => {
  it("shows what a $0 Go-plan run would cost at API prices", () => {
    render(<BuilderCard builder={builder({ apiCostUsd: 0.0213 })} onOpen={() => {}} />);
    expect(screen.getByText("$0.000")).toBeTruthy();
    expect(screen.getByText("≈ $0.021 at API prices")).toBeTruthy();
  });

  it("shows nothing extra without an estimate or when the real cost covers it", () => {
    const { unmount } = render(<BuilderCard builder={builder({})} onOpen={() => {}} />);
    expect(screen.queryByText(/at API prices/)).toBeNull();
    unmount();
    render(<BuilderCard builder={builder({ costUsd: 0.05, apiCostUsd: 0.04 })} onOpen={() => {}} />);
    expect(screen.queryByText(/at API prices/)).toBeNull();
  });
});
