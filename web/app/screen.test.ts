import { describe, expect, it } from "vitest";
import type { Builder, Project } from "../shared/types.ts";
import { sampleBuilders } from "./dev/sample.ts";
import {
  MAX_ON_SCREEN,
  builderMark,
  cellStatus,
  formatUsd,
  gridClass,
  liveOnScreen,
  removeFromScreen,
  summarize,
  switchOnScreen,
  toggleOnScreen,
} from "./screen.ts";

function builder(overrides: Partial<Builder>): Builder {
  return { ...sampleBuilders[0], openQuestion: undefined, stalled: false, ...overrides };
}

describe("on-screen list", () => {
  it("ticks up to four and never a fifth", () => {
    let on = ["a"];
    on = toggleOnScreen(on, "b");
    on = toggleOnScreen(on, "c");
    on = toggleOnScreen(on, "d");
    expect(on).toEqual(["a", "b", "c", "d"]);
    expect(MAX_ON_SCREEN).toBe(4);
    expect(toggleOnScreen(on, "e")).toEqual(["a", "b", "c", "d"]);
    expect(toggleOnScreen(on, "b")).toEqual(["a", "c", "d"]);
  });

  it("keeps the last project on screen", () => {
    expect(toggleOnScreen(["a"], "a")).toEqual(["a"]);
    expect(removeFromScreen(["a"], "a")).toEqual(["a"]);
    expect(removeFromScreen(["a", "b"], "a")).toEqual(["b"]);
  });

  it("switching puts the new project in the focused one's place", () => {
    expect(switchOnScreen(["a", "b"], "a", "c")).toEqual(["c", "b"]);
    expect(switchOnScreen(["a", "b"], "a", "b")).toEqual(["a", "b"]);
    expect(switchOnScreen([], null, "a")).toEqual(["a"]);
    expect(switchOnScreen(["a", "b", "c", "d"], null, "e")).toEqual(["a", "b", "c", "e"]);
  });

  it("drops keys with no project and repeats", () => {
    const projects = [{ key: "a" }, { key: "b" }] as Project[];
    expect(liveOnScreen(["a", "x", "a", "b"], projects)).toEqual(["a", "b"]);
  });

  it("uses no grid for one, two columns for two, 2 x 2 for three and four", () => {
    expect(gridClass(1)).toBe("");
    expect(gridClass(2)).toBe("screen-grid-2");
    expect(gridClass(3)).toBe("screen-grid-4");
    expect(gridClass(4)).toBe("screen-grid-4");
  });
});

describe("summaries", () => {
  it("marks each state with a glyph and a word", () => {
    const question = { id: "q", task: "t", project: "p", text: "?", options: [], askedAt: 0 };
    expect(builderMark(builder({ state: "running", openQuestion: question }))).toEqual({ kind: "asking", glyph: "?", word: "asking" });
    expect(builderMark(builder({ state: "running" }))).toEqual({ kind: "building", glyph: "●", word: "building" });
    expect(builderMark(builder({ state: "done" }))).toEqual({ kind: "review", glyph: "◆", word: "to review" });
    expect(builderMark(builder({ state: "merged" }))).toEqual({ kind: "merged", glyph: "✓", word: "merged" });
    expect(builderMark(builder({ state: "failed" })).kind).toBe("failed");
  });

  it("counts tasks and cost without merged or discarded builders", () => {
    const builders = [
      builder({ id: "1", project: "p", state: "running", costUsd: 0.25 }),
      builder({ id: "2", project: "p", state: "merged", costUsd: 5 }),
      builder({ id: "3", project: "p", state: "done", costUsd: 0.06 }),
      builder({ id: "4", project: "q", state: "running", costUsd: 1 }),
    ];
    const summary = summarize(builders, "p");
    expect(summary).toMatchObject({ tasks: 2, building: 1, review: 1, asking: 0 });
    expect(cellStatus(summary)).toBe("2 tasks · $0.31");
    expect(cellStatus(summarize(builders, "none"))).toBe("idle");
    expect(formatUsd(0.004)).toBe("<$0.01");
  });
});
