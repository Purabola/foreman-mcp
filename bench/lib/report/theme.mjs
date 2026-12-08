// Palette and grid for report.png. Two arm hues only: foreman teal, Claude
// Code burnt orange. Token types are lightness steps of the arm's own hue.

export const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';

export const INK = "#1d2733";
export const SECONDARY = "#5b6672";
export const HAIRLINE = "#c3ccd5";
export const GROUND = "#eef2f5";
export const SURFACE = "#f7f9fa";

export const ARMS = {
  F: {
    key: "F",
    name: "foreman",
    builderName: "DeepSeek builders",
    builderShort: "DeepSeek",
    base: "#0e6f6a",
    mid: "#3d968f",
    // input, output, cache read, cache write: dark to light
    shades: ["#093f3c", "#0e6f6a", "#3d968f", "#93c8c3"],
    onDark: "#ffffff",
    onLight: "#04201e",
  },
  C: {
    key: "C",
    name: "Claude Code",
    builderName: "Opus subagents",
    builderShort: "Opus subs",
    base: "#b5541b",
    mid: "#d0844c",
    shades: ["#6e2f0d", "#b5541b", "#d0844c", "#f0c5a3"],
    onDark: "#ffffff",
    onLight: "#2e1606",
  },
};

export const TOKEN_PARTS = [
  { key: "input", label: "input" },
  { key: "output", label: "output" },
  { key: "cacheRead", label: "cache read" },
  { key: "cacheWrite", label: "cache write" },
];

export const PAGE = { width: 1600, height: 1000, padX: 40, padTop: 32, padBottom: 30 };

const COLUMNS = 12;
const GAP = 20;

/** Pixel box for a span of the 12-column grid (1-based start column). */
export function col(start, span) {
  const columnWidth = (PAGE.width - PAGE.padX * 2 - GAP * (COLUMNS - 1)) / COLUMNS;
  return {
    x: Math.round(PAGE.padX + (start - 1) * (columnWidth + GAP)),
    w: Math.round(span * columnWidth + (span - 1) * GAP),
  };
}

export const GRID_GAP = GAP;
