import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { Action, Builder } from "../../../shared/types.ts";
import { BuildersGrid } from "./list.tsx";

const PROJECT = "a1b2c3d4e5f6";
const AT = Date.UTC(2026, 11, 8, 17, 20, 0);
const PANE_HEIGHT = 700;
const PANE_WIDTH = 1440;

// jsdom has no layout: give the scroll box the size a real pane would have.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("builders-scroll") ? PANE_HEIGHT : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("builders-scroll") ? PANE_WIDTH : 0;
    },
  });
});

afterAll(() => {
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
});

afterEach(() => {
  cleanup();
});

function actionOf(task: string, output?: string): Action {
  return {
    id: `${task}-step`,
    at: AT,
    project: PROJECT,
    actor: `builder:${task}`,
    task,
    kind: "command",
    title: "npm test",
    status: "ok",
    ...(output === undefined ? {} : { output }),
  };
}

function builderOf(index: number, recent: Action[] = [actionOf(`tm${index}`)]): Builder {
  return {
    id: `tm${index}`,
    project: PROJECT,
    title: `Builder ${index}`,
    mode: "build",
    state: "running",
    stalled: false,
    dependsOn: [],
    files: [],
    createdAt: AT - 60_000,
    startedAt: AT - 30_000,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    recent,
    live: null,
    artifacts: [],
  };
}

/** The shape of the card that broke the layout: one huge tool result. */
const HUGE_OUTPUT = Array.from({ length: 400 }, (_, index) => `line ${index} ${"x".repeat(300)}`).join(
  "\n",
);

function cards(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".builder-card"));
}

function renderGrid(count: number, extra: Partial<Builder> = {}) {
  const builders = Array.from({ length: count }, (_, index) => builderOf(index + 1));
  if (builders[0] !== undefined) builders[0] = { ...builders[0], ...extra };
  return render(<BuildersGrid builders={builders} onOpen={() => {}} />);
}

describe("BuildersGrid", () => {
  it("gives every card the same fixed cell height, even a card with a huge output", () => {
    const { container } = renderGrid(4, { recent: [actionOf("tm1", HUGE_OUTPUT)] });
    const rendered = cards(container);
    expect(rendered).toHaveLength(4);

    const heights = rendered.map((card) => card.style.height);
    expect(heights[0]).toBe(`${(PANE_HEIGHT - 8) / 2}px`);
    for (const height of heights) expect(height).toBe(heights[0]);
    expect(new Set(heights).size).toBe(1);
  });

  it("clips the huge output to a few short lines with an ellipsis", () => {
    const { container } = renderGrid(4, { recent: [actionOf("tm1", HUGE_OUTPUT)] });
    const output = container.querySelector(".builder-actions .action-output-text");
    const text = output?.textContent ?? "";

    expect(text.split("\n").length).toBeLessThanOrEqual(3);
    expect(text.length).toBeLessThan(600);
    expect(text.endsWith("…")).toBe(true);
    expect(text).not.toContain("line 3 ");
  });

  it("lays 4 builders out as a 2x2 and 7 as a 4x2 with two rows", () => {
    const four = renderGrid(4);
    const fourGrid = four.container.querySelector<HTMLElement>(".builders-grid");
    expect(fourGrid?.dataset.columns).toBe("2");
    expect(fourGrid?.dataset.rows).toBe("2");
    cleanup();

    const seven = renderGrid(7);
    const sevenGrid = seven.container.querySelector<HTMLElement>(".builders-grid");
    expect(sevenGrid?.dataset.columns).toBe("4");
    expect(sevenGrid?.dataset.rows).toBe("2");
  });

  it("keeps the 8-cell size past 8 builders and lets the pane scroll", () => {
    const { container } = renderGrid(10);
    const grid = container.querySelector<HTMLElement>(".builders-grid");
    const scroll = container.querySelector<HTMLElement>(".builders-scroll");

    expect(grid?.dataset.columns).toBe("4");
    expect(grid?.dataset.rows).toBe("3");
    expect(grid?.className).toContain("is-fixed");
    expect(scroll).toBeTruthy();

    const heights = cards(container).map((card) => card.style.height);
    expect(new Set(heights).size).toBe(1);
    expect(heights[0]).toBe(`${(PANE_HEIGHT - 8) / 2}px`);
  });
});
