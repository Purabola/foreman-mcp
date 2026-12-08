import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ContextMeter } from "./ContextMeter.tsx";

afterEach(() => {
  cleanup();
});

function track(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>(".ctx-track");
  if (element === null) throw new Error("no ctx-track");
  return element;
}

describe("ContextMeter", () => {
  it("writes used, limit and the rounded percent as text", () => {
    render(<ContextMeter used={95_000} limit={1_050_000} label="Context" />);
    expect(screen.getByText("95k / 1.05M (9%)")).toBeTruthy();
    expect(screen.getByText("Context")).toBeTruthy();
  });

  it("takes the ok tone below 70 percent", () => {
    const { container } = render(<ContextMeter used={500_000} limit={1_000_000} />);
    expect(track(container).className).toContain("ctx-ok");
    expect(track(container).getAttribute("aria-valuenow")).toBe("50");
  });

  it("warns from 70 up to 89 percent and errors from 90", () => {
    const warn = render(<ContextMeter used={700_000} limit={1_000_000} />);
    expect(track(warn.container).className).toContain("ctx-warn");
    warn.unmount();

    const mid = render(<ContextMeter used={890_000} limit={1_000_000} />);
    expect(track(mid.container).className).toContain("ctx-warn");
    mid.unmount();

    const err = render(<ContextMeter used={900_000} limit={1_000_000} />);
    expect(track(err.container).className).toContain("ctx-err");
  });

  it("draws a tick at the auto-compact marker and none without one", () => {
    const withMarker = render(<ContextMeter used={400_000} limit={1_000_000} marker={800_000} />);
    const tick = withMarker.container.querySelector<HTMLElement>(".ctx-tick");
    expect(tick?.style.left).toBe("80%");
    expect(tick?.getAttribute("title")).toBe("auto-compact at 800k");
    withMarker.unmount();

    const without = render(<ContextMeter used={400_000} limit={1_000_000} marker={null} />);
    expect(without.container.querySelector(".ctx-tick")).toBeNull();
  });

  it("survives a zero limit without dividing by zero", () => {
    const { container } = render(<ContextMeter used={10} limit={0} />);
    expect(track(container).className).toContain("ctx-ok");
    expect(container.querySelector<HTMLElement>(".ctx-fill")?.style.width).toBe("0%");
  });
});
