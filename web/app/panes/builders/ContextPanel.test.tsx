import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { BuilderContext } from "../../../shared/types.ts";
import { ContextPanel } from "./ContextPanel.tsx";

afterEach(() => {
  cleanup();
});

const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

function makeContext(overrides: Partial<BuilderContext> = {}): BuilderContext {
  return {
    used: 400_000,
    limit: 1_000_000,
    compactAt: 900_000,
    compactions: 2,
    system: [
      { label: "Agent prompt", tokens: 10_000 },
      { label: "Skills", tokens: 2_000 },
      { label: "AGENTS.md", tokens: 6_000 },
    ],
    toolsTokens: 24_000,
    model: "anthropic/claude-sonnet-4-5",
    measuredAt: AT - 12_000,
    ...overrides,
  };
}

function partLabels(container: HTMLElement): string[] {
  const rows = container.querySelectorAll("table.ctx-table tbody tr");
  return Array.from(rows).map((row) => row.querySelector("td")?.textContent ?? "");
}

describe("ContextPanel", () => {
  it("shows the empty state until the builder has been measured", () => {
    render(<ContextPanel context={undefined} now={AT} />);
    expect(screen.getByText("Context is measured while the builder runs.")).toBeTruthy();
    expect(screen.queryByRole("meter")).toBeNull();
  });

  it("sorts the system prompt parts by tokens, largest first, then tools", () => {
    const { container } = render(<ContextPanel context={makeContext()} now={AT} />);
    expect(partLabels(container)).toEqual([
      "Agent prompt",
      "AGENTS.md",
      "Skills",
      "Tool definitions",
    ]);
  });

  it("shows tokens and the share of the window for every row", () => {
    render(<ContextPanel context={makeContext()} now={AT} />);
    expect(screen.getByText("400k / 1M (40%)")).toBeTruthy();

    const toolsRow = document.querySelector("table.ctx-table tr.ctx-tools-row");
    const cells = Array.from(toolsRow?.querySelectorAll("td") ?? []).map((cell) => cell.textContent);
    expect(cells).toEqual(["Tool definitions", "24k", "6%"]);
  });

  it("keeps a fraction of a percent visible instead of rounding it to zero", () => {
    render(<ContextPanel context={makeContext()} now={AT} />);
    const skills = Array.from(document.querySelectorAll("table.ctx-table tbody tr")).find(
      (row) => row.querySelector("td")?.textContent === "Skills",
    );
    expect(skills?.querySelectorAll("td")[2]?.textContent).toBe("0.5%");
  });

  it("reads model, compactions, the marker and the measurement age", () => {
    render(<ContextPanel context={makeContext()} now={AT} />);
    expect(screen.getByText("anthropic/claude-sonnet-4-5")).toBeTruthy();
    expect(screen.getByText("2 compactions")).toBeTruthy();
    expect(screen.getByText("900k tok")).toBeTruthy();
    expect(screen.getByText("updated 12s ago")).toBeTruthy();
    expect(
      screen.getByRole("meter").querySelector<HTMLElement>(".ctx-tick")?.style.left,
    ).toBe("90%");
  });

  it("says no compactions in the singular case", () => {
    render(<ContextPanel context={makeContext({ compactions: 1 })} now={AT} />);
    expect(screen.getByText("1 compaction")).toBeTruthy();
  });
});
