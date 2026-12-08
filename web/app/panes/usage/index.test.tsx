import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { dispatch } from "../../store.ts";
import { sampleSnapshot } from "../../dev/sample.ts";
import { UsagePane } from "./index.tsx";

beforeEach(() => {
  dispatch({ type: "snapshot", data: sampleSnapshot });
});

afterEach(() => {
  cleanup();
});

function ariaSort(label: string): string | null {
  const button = screen.getByRole("button", { name: `Sort by ${label}` });
  return button.closest("th")?.getAttribute("aria-sort") ?? null;
}

function builderIds(container: HTMLElement): string[] {
  const rows = container.querySelectorAll("table.usage-builders tbody tr");
  return Array.from(rows).map((row) => row.querySelector("td")?.textContent ?? "");
}

describe("UsagePane builders table", () => {
  it("starts on the selected project, sorted by cost, highest first", () => {
    const { container } = render(<UsagePane />);
    expect(builderIds(container)).toEqual(["tm1", "tm4", "tm2", "tm3"]);
  });

  it("re-sorts when a header button is clicked and marks the column with aria-sort", () => {
    const { container } = render(<UsagePane />);

    expect(ariaSort("cost")).toBe("descending");

    fireEvent.click(screen.getByRole("button", { name: "Sort by id" }));
    expect(ariaSort("id")).toBe("ascending");
    expect(ariaSort("cost")).toBe("none");
    expect(builderIds(container)).toEqual(["tm1", "tm2", "tm3", "tm4"]);

    fireEvent.click(screen.getByRole("button", { name: "Sort by id" }));
    expect(builderIds(container)).toEqual(["tm4", "tm3", "tm2", "tm1"]);
  });

  it("shows a totals row that sums the rows on screen", () => {
    render(<UsagePane />);
    const totals = document.querySelector("table.usage-builders tfoot tr");
    expect(totals).not.toBeNull();
    const cells = Array.from(totals?.querySelectorAll("th, td") ?? []).map(
      (cell) => cell.textContent,
    );
    expect(cells).toEqual(["Totals", "491.2k", "75.8k", "2.54M", "$0.091", "5.1", "116.1", "4h 9m"]);
  });

  it("adds every project when All projects is pressed", () => {
    const { container } = render(<UsagePane />);
    fireEvent.click(screen.getByRole("button", { name: "All projects" }));
    expect(builderIds(container)).toEqual(["tm1", "tm4", "tm2", "tm5", "tm3"]);
    expect(screen.getByRole("button", { name: "All projects" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("renders the subscription windows from the Opus rate limit", () => {
    render(<UsagePane />);
    expect(screen.getByText("5-hour window")).toBeTruthy();
    expect(screen.getByText("7-day window")).toBeTruthy();
    expect(screen.getByText("42%")).toBeTruthy();
    expect(screen.getByText("31%")).toBeTruthy();
  });
});
