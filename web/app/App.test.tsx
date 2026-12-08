import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { GoWindow, OpencodeGoUsage } from "../shared/types.ts";
import { GoStatus } from "./App.tsx";

afterEach(() => {
  cleanup();
});

function window(percent: number, limited = false): GoWindow {
  return { percent, limited, resetsAt: 0 };
}

function usage(rolling: GoWindow, weekly: GoWindow): OpencodeGoUsage {
  return {
    rolling,
    weekly,
    monthly: window(4),
    usageURL: null,
    fetchedAt: 0,
  };
}

describe("GoStatus", () => {
  it("renders nothing when the Go service is off", () => {
    const { container } = render(<GoStatus usage={null} />);
    expect(container.textContent).toBe("");
  });

  it("shows the rolling window and the weekly window", () => {
    render(<GoStatus usage={usage(window(37), window(12))} />);

    expect(screen.getByText("Go 37% · 5h")).toBeTruthy();
    expect(screen.getByText("wk 12%")).toBeTruthy();
  });

  it("uses the warn tone from 80 percent", () => {
    render(<GoStatus usage={usage(window(85), window(12))} />);

    const rolling = screen.getByText("Go 85% · 5h");
    expect(rolling.className).toContain("is-warn");
  });

  it("uses the err tone and the word limited when a window is limited", () => {
    render(<GoStatus usage={usage(window(100, true), window(97))} />);

    const rolling = screen.getByText("Go limited · 5h");
    expect(rolling.className).toContain("is-err");
    expect(screen.getByText("wk 97%").className).toContain("is-err");
  });
});
