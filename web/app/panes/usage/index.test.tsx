import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { OpencodeGoUsage, Snapshot } from "../../../shared/types.ts";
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
    expect(cells).toEqual(["Totals", "491.2k", "75.8k", "2.54M", "$0.091", "-", "48.5", "116.1", "4h 9m"]);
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

describe("UsagePane API-equivalent cost", () => {
  function withApiCosts(): Snapshot {
    const usage = sampleSnapshot.usage;
    return {
      ...sampleSnapshot,
      builders: sampleSnapshot.builders.map((builder) => ({ ...builder, costUsd: 0, apiCostUsd: 0.2134 })),
      usage: {
        ...usage,
        builders: {
          ...usage.builders,
          today: { ...usage.builders.today, costUsd: 0, apiCostUsd: 0.5 },
          month: { ...usage.builders.month, costUsd: 0, apiCostUsd: 3.21 },
        },
      },
    };
  }

  it("shows the estimate next to the real cost in the builder rows and totals", () => {
    dispatch({ type: "snapshot", data: withApiCosts() });
    const { container } = render(<UsagePane />);
    expect(screen.getByRole("button", { name: "Sort by api cost ≈" })).toBeTruthy();
    const cells = Array.from(container.querySelectorAll("table.usage-builders tbody tr:first-child td"));
    expect(cells[6]?.textContent).toBe("$0");
    expect(cells[7]?.textContent).toBe("≈ $0.213");
    const totals = container.querySelectorAll("table.usage-builders tfoot td");
    expect(totals[3]?.textContent).toBe("$0");
    expect(totals[4]?.textContent).toBe("≈ $0.854");
  });

  it("adds '≈ $X at API prices' to the today and month cost tiles", () => {
    dispatch({ type: "snapshot", data: withApiCosts() });
    render(<UsagePane />);
    expect(screen.getByText("≈ $0.500 at API prices")).toBeTruthy();
    expect(screen.getByText("≈ $3.21 at API prices")).toBeTruthy();
  });

  it("adds nothing when the server sent no estimate", () => {
    render(<UsagePane />);
    expect(screen.queryByText(/at API prices/)).toBeNull();
  });
});

function goSnapshot(go: OpencodeGoUsage | null): Snapshot {
  return { ...sampleSnapshot, usage: { ...sampleSnapshot.usage, opencodeGo: go } };
}

function sampleGo(overrides: Partial<OpencodeGoUsage> = {}): OpencodeGoUsage {
  const go = sampleSnapshot.usage.opencodeGo;
  if (go === null) throw new Error("sample has no Go usage");
  return { ...go, ...overrides };
}

function meterFor(name: string): HTMLElement {
  return screen.getByRole("progressbar", { name: `${name} OpenCode Go usage` });
}

describe("UsagePane OpenCode Go panel", () => {
  it("leads with the three subscription windows and links to the usage page", () => {
    const { container } = render(<UsagePane />);

    const headings = Array.from(container.querySelectorAll(".panel-title")).map(
      (title) => title.textContent,
    );
    // The billing switch sits above the windows it spends from.
    expect(headings[0]).toBe("Builder billing");
    expect(headings[1]).toBe("OpenCode Go");
    expect(screen.getByText("5-hour rolling")).toBeTruthy();
    expect(screen.getByText("Weekly")).toBeTruthy();
    expect(screen.getByText("Monthly")).toBeTruthy();
    expect(screen.getByText("37%")).toBeTruthy();

    const link = screen.getByRole("link", { name: "Open OpenCode usage page" });
    expect(link.getAttribute("href")).toBe("https://opencode.ai/console");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("shows the reset countdown and no LIMITED tag below the thresholds", () => {
    render(<UsagePane />);
    expect(screen.queryByText("LIMITED")).toBeNull();
    expect(screen.getAllByText(/resets in/).length).toBeGreaterThanOrEqual(3);
    expect(meterFor("5-hour rolling").className).toContain("meter-ok");
  });

  it("warns from 60 percent and errors from 90 or when limited", () => {
    dispatch({
      type: "snapshot",
      data: goSnapshot(
        sampleGo({
          rolling: { percent: 72, limited: false, resetsAt: sampleSnapshot.at + 3_600_000 },
          weekly: { percent: 91, limited: false, resetsAt: sampleSnapshot.at + 3_600_000 },
          monthly: { percent: 12, limited: true, resetsAt: sampleSnapshot.at + 3_600_000 },
        }),
      ),
    });
    render(<UsagePane />);

    expect(meterFor("5-hour rolling").className).toContain("meter-warn");
    expect(meterFor("Weekly").className).toContain("meter-err");
    expect(meterFor("Monthly").className).toContain("meter-err");
    expect(screen.getAllByText("LIMITED").length).toBe(1);
    expect(screen.getByText("91%")).toBeTruthy();
  });

  it("explains the panel when the service is off or not signed in", () => {
    dispatch({ type: "snapshot", data: goSnapshot(null) });
    render(<UsagePane />);

    expect(
      screen.getByText(
        "Shown when the OpenCode service is running and signed in to OpenCode Go.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open OpenCode usage page" })).toBeNull();
  });

  it("keeps the API-equivalent estimates collapsed by default", () => {
    const { container } = render(<UsagePane />);
    const details = container.querySelector("details.usage-estimates");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("API-equivalent estimates");
    expect(details?.textContent).toContain("Opus runs on your Claude subscription");
  });

  it("says when the idle service will be stopped, and the idle timeout", () => {
    const stopsAt = new Date(2026, 11, 8, 14, 20, 0).getTime();
    dispatch({
      type: "snapshot",
      data: {
        ...sampleSnapshot,
        services: {
          opencode: { state: "running", startedByForeman: true, idleSince: stopsAt - 300_000, stopsAt },
          idleMinutes: 45,
        },
      },
    });
    render(<UsagePane />);

    expect(screen.getByText("stops at 14:20 if still idle")).toBeTruthy();
    expect(screen.getByText("idle timeout 45m")).toBeTruthy();
  });

  it("stays quiet about a stop when none is scheduled", () => {
    render(<UsagePane />);
    expect(screen.queryByText(/stops at/)).toBeNull();
    expect(screen.getByText("no stop scheduled")).toBeTruthy();
  });

  it("puts the daily tiles in the panel after the services line", () => {    const { container } = render(<UsagePane />);
    const headings = Array.from(container.querySelectorAll(".panel-title")).map(
      (title) => title.textContent,
    );
    expect(headings.slice(0, 5)).toEqual([
      "Builder billing",
      "OpenCode Go",
      "Claude subscription",
      "Services",
      "Today",
    ]);
    expect(screen.getByText("Builder tokens today")).toBeTruthy();
    expect(screen.getByText("Aggregate speed now")).toBeTruthy();
    expect(screen.getByText("Builder avg speed today")).toBeTruthy();
    expect(screen.getByText("Opus tokens today")).toBeTruthy();
    expect(screen.getByText("Opus avg speed")).toBeTruthy();
    expect(screen.getByText("OpenCode service")).toBeTruthy();
    expect(screen.getByText("started by foreman")).toBeTruthy();
    expect(screen.getByText("idle timeout 1h")).toBeTruthy();
  });
});
