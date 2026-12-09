import { describe, expect, it } from "vitest";
import { GRID_GAP, NARROW_GRID_PX, cellHeight, gridShape } from "./grid.ts";

const WIDE = 1440;
const NARROW = 1024;

describe("gridShape", () => {
  it("gives one builder the whole pane and two a pair of halves", () => {
    expect(gridShape(1, WIDE)).toEqual({ columns: 1, rows: 1, cellRows: 1 });
    expect(gridShape(2, WIDE)).toEqual({ columns: 2, rows: 1, cellRows: 1 });
  });

  it("rounds 3 and 4 up to the same 2x2", () => {
    expect(gridShape(3, WIDE)).toEqual({ columns: 2, rows: 2, cellRows: 2 });
    expect(gridShape(4, WIDE)).toEqual({ columns: 2, rows: 2, cellRows: 2 });
  });

  it("puts 5 to 8 in a 4x2, and a 2x4 under 1100 px", () => {
    for (const count of [5, 6, 7, 8]) {
      expect(gridShape(count, WIDE)).toEqual({ columns: 4, rows: 2, cellRows: 2 });
      expect(gridShape(count, NARROW)).toEqual({ columns: 2, rows: 4, cellRows: 4 });
    }
    expect(NARROW).toBeLessThan(NARROW_GRID_PX);
  });

  it("keeps the 8-cell size past 8 builders and adds rows", () => {
    expect(gridShape(9, WIDE)).toEqual({ columns: 4, rows: 3, cellRows: 2 });
    expect(gridShape(10, WIDE)).toEqual({ columns: 4, rows: 3, cellRows: 2 });
    expect(gridShape(10, NARROW)).toEqual({ columns: 2, rows: 5, cellRows: 4 });
  });

  it("treats an unmeasured or empty grid as one cell wide", () => {
    expect(gridShape(1, 0)).toEqual({ columns: 1, rows: 1, cellRows: 1 });
    expect(gridShape(4, 0)).toEqual({ columns: 2, rows: 2, cellRows: 2 });
  });
});

describe("cellHeight", () => {
  it("splits the pane height between the reference rows, gaps excluded", () => {
    expect(cellHeight(800, gridShape(1, WIDE), GRID_GAP)).toBe(800);
    expect(cellHeight(800, gridShape(2, WIDE), GRID_GAP)).toBe(800);
    expect(cellHeight(800, gridShape(4, WIDE), GRID_GAP)).toBe(396);
    expect(cellHeight(800, gridShape(7, WIDE), GRID_GAP)).toBe(396);
  });

  it("uses the 8-cell height for a scrolling grid of more than 8", () => {
    expect(cellHeight(800, gridShape(10, WIDE), GRID_GAP)).toBe(396);
    expect(cellHeight(800, gridShape(10, NARROW), GRID_GAP)).toBe(194);
  });
});
