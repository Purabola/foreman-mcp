// Pure layout rules for the builders grid. The pane lays the cards out by
// count, rounded up to a power of two, so the grid always has the same shape
// for 3 and 4 builders, for 5 to 8, and so on. Kept out of the component so
// the shapes can be tested without a DOM.

/** Gap between cells, in px. Keep in sync with `.builders-grid` in app.css. */
export const GRID_GAP = 8;

/** Below this pane width the 5-8 grid stands upright (2 columns, 4 rows). */
export const NARROW_GRID_PX = 1100;

export interface GridShape {
  columns: number;
  /** Rows the cards actually occupy (more than `cellRows` past 8 builders). */
  rows: number;
  /**
   * Rows of the reference 1/2/4/8 layout at this width. A cell keeps this
   * height even when more than 8 builders push the grid past the pane.
   */
  cellRows: number;
}

/**
 * Columns and rows for a number of cards. 1 fills the pane, 2 splits it into
 * halves, 3-4 make a 2x2, 5-8 a 4x2 (2x4 under ~1100 px). Past 8 the cells
 * keep the 8-cell size and the pane scrolls vertically.
 */
export function gridShape(count: number, width: number): GridShape {
  const cards = Math.max(0, Math.trunc(count));
  const narrow = width > 0 && width < NARROW_GRID_PX;

  if (cards <= 1) return { columns: 1, rows: 1, cellRows: 1 };
  if (cards === 2) return { columns: 2, rows: 1, cellRows: 1 };
  if (cards <= 4) return { columns: 2, rows: 2, cellRows: 2 };

  const columns = narrow ? 2 : 4;
  const cellRows = narrow ? 4 : 2;
  const rows = cards <= 8 ? cellRows : Math.ceil(cards / columns);
  return { columns, rows, cellRows };
}

/** Height of one cell when the grid has `height` px to fill. */
export function cellHeight(height: number, shape: GridShape, gap = GRID_GAP): number {
  const rows = Math.max(1, shape.cellRows);
  return Math.max(0, (height - gap * (rows - 1)) / rows);
}

/** The grid is only worth measuring this tall; below it the CSS fallback runs. */
export const MIN_GRID_PX = 240;
