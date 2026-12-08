import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { OpusState } from "../../../shared/types.ts";
import { ContextPanel } from "./ContextPanel.tsx";

afterEach(() => {
  cleanup();
});

function opus(overrides: Partial<OpusState> = {}): OpusState {
  return {
    project: "a1b2c3d4e5f6",
    sessionId: "opus-session-1",
    phase: "idle",
    since: Date.UTC(2026, 11, 8, 17, 20, 0),
    model: "claude-opus-5-5",
    tokens: { input: 1200, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    apiEquivCostUsd: 0.1,
    speed: { avgTokPerSec: 38.2, recentTokPerSec: 44.1 },
    contextTokens: 96_400,
    processAlive: true,
    effort: "high",
    permissionMode: "auto",
    live: null,
    context: {
      used: 96_400,
      limit: 1_000_000,
      startupTokens: 21_300,
      compactions: 2,
      lastCompactAt: Date.UTC(2026, 11, 8, 18, 5, 0),
      skills: ["foreman", "antialgorithm"],
      mcpServers: ["foreman", "shared-memory"],
      toolCount: 24,
    },
    ...overrides,
  };
}

describe("ContextPanel", () => {
  it("shows the empty state before the first reply", () => {
    render(<ContextPanel opus={undefined} />);
    expect(screen.getByText("Shown after the first reply.")).toBeTruthy();
  });

  it("shows the empty state when context is null", () => {
    render(<ContextPanel opus={opus({ context: null })} />);
    expect(screen.getByText("Shown after the first reply.")).toBeTruthy();
  });

  it("shows the context diagnostics when the server has them", () => {
    render(<ContextPanel opus={opus()} />);

    expect(screen.getByText("96.4k")).toBeTruthy();
    expect(screen.getByText("1.00M")).toBeTruthy();
    expect(screen.getByText("10%")).toBeTruthy();
    expect(screen.getByText("21.3k")).toBeTruthy();
    expect(screen.getByText(/first call of this process/)).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText(/last /)).toBeTruthy();
    expect(screen.getByText("claude-opus-5-5")).toBeTruthy();
    expect(screen.getByText("high")).toBeTruthy();
    expect(screen.getByText("Auto")).toBeTruthy();
    expect(screen.getByText("alive")).toBeTruthy();
    expect(screen.getAllByText("foreman").length).toBeGreaterThan(0);
    expect(screen.getByText("antialgorithm")).toBeTruthy();
    expect(screen.getByText("shared-memory")).toBeTruthy();
    expect(screen.getByText("24")).toBeTruthy();
  });

  it("says when the process is not running", () => {
    render(<ContextPanel opus={opus({ processAlive: false })} />);
    expect(screen.getByText("not running")).toBeTruthy();
  });

  it("names the permission mode, Ask for manual", () => {
    render(<ContextPanel opus={opus({ permissionMode: "manual" })} />);
    expect(screen.getByText("Ask")).toBeTruthy();
  });
});
