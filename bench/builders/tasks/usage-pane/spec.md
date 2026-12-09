# Usage pane for the Foreman dashboard

## Goal

Build the **Usage** pane of the Foreman web dashboard (React 19 + Vite + TypeScript, dark theme). It shows every builder run in one table: what ran, on which model, how it ended, how long it took, and what it cost. The user can sort, filter and search, sees totals for what is on screen, sees a small cost-per-day chart above the table, and can drive the table with the keyboard.

The app shell, theme, data loader and fixture already exist. You write only the pane.

## Files

You own these two files. Edit them in place.

- `src/UsagePane.tsx`: must keep the named export `export function UsagePane()` (no props). `src/App.tsx` already renders `<UsagePane />`.
- `src/usage.css`: all styles for the pane. `src/UsagePane.tsx` already imports it.

You may add new files under `src/usage/` (for example `format.ts`, `Sparkline.tsx`, `Drawer.tsx`).

Do not edit anything else: not `src/App.tsx`, `src/app.css`, `src/theme.css`, `src/data.ts`, `src/types.ts`, `src/fixtures/`, `index.html`, `package.json`, or the lockfile. Do not add dependencies; there is no network. Use only React and the browser.

## What already exists

- `src/theme.css`: design tokens as CSS variables. Use them; do not hard-code colours, spacing or fonts. Read the file first. Key tokens: surfaces `--bg --surface --surface-2 --surface-3`, lines `--border --border-strong`, text `--text --text-muted --text-faint`, accent `--accent --accent-soft --accent-ink --focus-ring`, status colours `--status-done --status-failed --status-stopped`, chart colours `--series-1 --series-2 --series-3`, spacing `--space-1..7`, type `--fs-xs..2xl`, `--font-display --font-body --font-mono`, radius `--radius-sm..xl`, motion `--dur-fast --dur-base`, `--shadow-raised`. There is a `.visually-hidden` class and a global `:focus-visible` outline.
- `src/data.ts`: `loadRuns(): Promise<Run[]>`. Calling it again reloads (that is how Retry works). The URL query string forces states: `?state=loading` never settles, `?state=error` always rejects, `?state=error-once` rejects on the first call only, `?state=empty` resolves with `[]`. Without a query it resolves with 40 runs after 700 ms, newest first.
- `src/types.ts`: the `Run` type (`id, task, model, route, status, startedAt, minutes, tokensIn, tokensOut, costUsd`). `status` is `"done" | "failed" | "stopped"`. `startedAt` is an ISO string in UTC ending in `Z`.
- `src/App.tsx` / `src/app.css`: header, sidebar, and a scrolling `<main>` that hosts the pane. The `<main>` has 24px top padding and 32px side padding and is the scroll container.

## Layout and visual direction

The look is a calm bench instrument: graphite ground, one phosphor-lime accent, thin borders, tabular numerals. No gradients, no glass, no emoji, no purple. Radius scale: inputs, buttons and chips use `--radius-md`; cards and the table use `--radius-lg`; the drawer uses `--radius-xl`. Hover feedback changes colour or border only (no scaling). Transitions are 120-200 ms and must be off under `prefers-reduced-motion` (the theme already shortens them globally; do not add long animations).

Top to bottom, inside one `<section data-testid="usage-pane">`:

1. **Heading row.** `<h2>Usage</h2>` on the left (display font, `--fs-xl`). On the right, a count line `data-testid="usage-count"`, muted, small, tabular numerals.
2. **Sparkline card** (only in the ready state with at least one row): a `--surface` card with a border. Left: a caption "Cost per day by model, UTC" and the chart (about 64px tall, full card width). Right: the legend. See "Sparkline".
3. **Toolbar:** three labelled controls in one wrapping row with 24px gaps: the search field, the model select, the status chips. Labels sit above each control in small uppercase muted text. Controls are 34px high.
4. **Table card:** a `--surface` card with a border containing the table. The header row is sticky at the top of the scroll area and the totals row is sticky at the bottom, both with solid backgrounds (`--surface-2` for the header, `--surface-3` for the totals) so rows scroll under them.
5. **Hint line** under the table in `--text-faint`: "Up and Down arrows move between rows. Enter opens the run details."

Table styling: header labels uppercase, `--fs-xs`, muted, letter-spaced; body text `--fs-sm`; rows separated by 1px `--border` lines; numeric columns right-aligned with `font-variant-numeric: tabular-nums`; the model column in `--font-mono` at `--fs-xs`, muted; long task titles truncate with an ellipsis (keep the full text in the DOM and in a `title` attribute). Row hover and the focused row use `--surface-2`. The open row uses `--accent-soft`. The header of the sorted column turns `--accent` and shows a small arrow that points the sort direction.

Status cell: a small shape plus the word, coloured with the status token (done = circle, failed = triangle, stopped = square). Never colour alone. The DOM text of the cell is exactly the status word in lower case.

Filter chips look like small buttons (34px high, `--radius-md`, border `--border-strong`). A pressed chip gets `--accent-soft` background, an `--accent` border and a small check mark in front of the word. A pressed chip must differ from an unpressed one by more than colour (the check mark).

Detail drawer: a floating panel fixed to the right (top 72px, right 16px, bottom 16px, width 360px), `--surface-2` background, `--border-strong` border, `--radius-xl`, `--shadow-raised`. It is not modal: the table stays visible and usable. A 200 ms slide-in is fine.

Viewport: it is checked at 1280x800. Nothing may overflow horizontally.

## States and their exact text

The pane always shows its `<h2>Usage</h2>`. Then exactly one of these:

| State | Element | Exact text |
|---|---|---|
| Loading (while `loadRuns()` is pending, also on every Retry) | `data-testid="usage-loading"`, `role="status"` | `Loading usage data` |
| Error (`loadRuns()` rejected) | `data-testid="usage-error"`, `role="alert"` | title `Could not load usage data`, then the text `The usage service did not respond. Check your connection and try again.` and a Retry button |
| Empty (resolved with no runs) | `data-testid="usage-empty"` | title `No runs yet`, then the text `Builder runs appear here after the first delegate finishes.` |
| Ready | sparkline, toolbar, table, totals | see below |

The Retry button is a `<button>` with `data-testid="usage-retry"` and the text `Retry`. Clicking it shows the loading state again and calls `loadRuns()` again. Do not print the raw error and do not write anything to the console (`console.log/warn/error` are all forbidden in your code).

In the ready state, when the filters leave zero rows, replace the sparkline, table and hint with `data-testid="usage-no-match"`: title `No runs match these filters`, text `Clear a filter or search for a different task title.` and a `<button data-testid="usage-clear-filters">` with the text `Clear filters`. The toolbar stays visible. Clear filters resets the model to All models, releases every chip and empties the search.

## Table

Columns, in this order, with these header labels: `Task`, `Model`, `Status`, `Minutes`, `Tokens`, `Cost`.

- Task: `run.task`. Model: `run.model` (the full id). Status: `run.status`. Minutes: `run.minutes`. Tokens: `run.tokensIn + run.tokensOut`. Cost: `run.costUsd`.
- Default order (nothing sorted): the order `loadRuns()` returned.
- Use a real `<table>` with `<caption class="visually-hidden">Builder runs</caption>`, `<thead>`, `<tbody>`, `<tfoot>`, and `<th scope="col">` headers.

### Sorting

Every header contains one `<button type="button">` that sorts the table. The arrow glyph inside it must be `aria-hidden="true"`.

- First click on a column: ascending. Click on the same column again: descending. Again: ascending (it only toggles between the two). Clicking a different column starts that column at ascending.
- The `<th>` of the sorted column has `aria-sort="ascending"` or `aria-sort="descending"`. Other headers have no `aria-sort` attribute (or `"none"`).
- Task, Model and Status compare text with `a.localeCompare(b, "en", { sensitivity: "base" })`. Minutes, Tokens and Cost compare numbers (tokens = in + out).
- Ties keep a stable order: break ties by `run.id` ascending, whatever the direction.
- Sorting is applied after filtering. Changing a filter keeps the current sort.

### Filters (all combine with AND)

- **Model select**: a native `<select>` with the visible label `Model`. First option: value `""`, text `All models`. Then one option per distinct model id, value and text both the model id, sorted alphabetically (`localeCompare`, `"en"`). Built from the loaded data.
- **Status chips**: three `<button type="button">` toggles with the texts `done`, `failed`, `stopped` (in that order), each with `aria-pressed="true"` or `"false"`. None pressed means all statuses. Several pressed chips combine with OR (a row shows if its status is any pressed one). Wrap them in `role="group"` labelled `Status`.
- **Search**: `<input type="search">` with the visible label `Search tasks` and the placeholder `Task title`. Case-insensitive substring match on `run.task`; leading and trailing spaces of the query are ignored; an empty query matches everything.
- The count line (`usage-count`) reads `{shown} of {total} runs`, for example `40 of 40 runs`, `7 of 40 runs`, `0 of 40 runs`. `{total}` is the number of loaded runs. Always the plural word `runs`.

### Totals row

A `<tr data-testid="totals-row">` in `<tfoot>`, always visible at the bottom of the scroll area. It sums the **filtered** rows (not the whole data set). Sum the raw numbers, then format the sum (do not add up rounded values).

- `totals-count` (a cell spanning the first three columns): `{n} runs`, for example `40 runs`.
- `totals-minutes`, `totals-tokens`, `totals-cost`: in the Minutes, Tokens and Cost columns, formatted with the rules below.

### Number formatting (exact)

- **Minutes**: `n.toFixed(1)`, so `7.82` shows as `7.8` and `14.3` as `14.3`.
- **Tokens**: whole number with a comma every three digits: `n.toLocaleString("en-US")`, so `137799` shows as `137,799`.
- **Cost**: a dollar sign and `n.toFixed(3)`: `0.0625` shows as `$0.063`, `1.251` as `$1.251`.
- Detail drawer started time: `YYYY-MM-DD HH:mm UTC`, in UTC taken from the ISO string (no time zone conversion): `2026-12-08T20:06:12Z` shows as `2026-12-08 20:06 UTC`.

## Sparkline

An inline `<svg data-testid="usage-sparkline" role="img" aria-label="Cost per day per model">`, no chart library. It is drawn from the **filtered** rows and is only shown when there is at least one row.

- Days are UTC calendar days taken from `startedAt` (`startedAt.slice(0, 10)`). The x axis covers every day from the first to the last day present in the filtered rows, inclusive, including days with no runs (their cost is 0).
- One `<path data-testid="spark-line" data-model="{model id}">` per model that has at least one filtered row, stroke only, no fill. Its `d` attribute is `M x y L x y L x y ...` with exactly one point per day, left to right. A single day gives just `M x y`.
- Cost of a point = sum of `costUsd` of that model's filtered runs on that day. All lines share one y scale from 0 to the largest daily value.
- Use `preserveAspectRatio="none"` with `vector-effect: non-scaling-stroke` so lines stay thin. Colour the lines with `var(--series-1)`, `--series-2`, `--series-3`, assigned by the model's position in the alphabetically sorted list of **all** loaded models (so a model keeps its colour while filtering).
- Legend: `<ul data-testid="usage-legend">` with one `<li data-testid="legend-item" data-model="{id}">` per drawn model. Each item has a colour swatch, the model id as text, and the model's filtered cost sum (format as cost). Colour is never the only identifier.
- Optional but welcome: the first and last day as small labels under the chart, and the peak daily cost in the card header.

## Keyboard

- Body rows are `<tr data-testid="run-row" data-run-id="{run.id}">`. They use a roving tabindex: exactly one body row has `tabindex="0"` (the first row at start, afterwards the last focused row), all others `tabindex="-1"`. If the tabbable row disappears after a filter, the first row becomes the tabbable one.
- `ArrowDown` / `ArrowUp` while a row is focused: move focus to the next / previous row (call `preventDefault`). They stop at the first and last row (no wrap).
- `Enter` on a focused row opens the detail drawer for that run. Clicking a row opens it too.
- When the drawer opens, focus moves to its close button.
- `Escape` closes the drawer (even if focus is elsewhere on the page) and puts focus back on the row that was opened, found by run id, so it still works after the table was re-sorted. The close button does the same.
- The focused row has a visible focus indicator (outline or ring, not removed).

## Detail drawer

`<aside role="dialog" aria-labelledby="{id of the title}" data-testid="run-drawer">`, rendered only while a run is open. It stays open if the user changes a filter. Content, top to bottom:

- Title `<h3 data-testid="drawer-title">` with the task title, and a close `<button type="button" data-testid="drawer-close" aria-label="Close details">` with an icon (inline SVG, `aria-hidden`).
- A `<dl>` with these rows. The `<dt>` is the label, the `<dd>` carries the test id and only the value (no units, no label text inside):
  - `Model` → `drawer-model`: model id
  - `Route` → `drawer-route`: `run.route`
  - `Status` → `drawer-status`: the status word (a status shape may sit beside it)
  - `Started` → `drawer-started`: formatted as above
  - `Minutes` → `drawer-minutes`: minutes format
  - `Tokens in` → `drawer-tokens-in`: tokens format
  - `Tokens out` → `drawer-tokens-out`: tokens format
  - `Cost (USD)` → `drawer-cost`: cost format
- A small hint at the bottom: `Esc closes this panel.`

## Accessibility

- Every control has an accessible name: the select and the search input through real `<label>` elements; the chips by their text; the close button by `aria-label`.
- Text contrast at least 4.5:1 against its actual background (3:1 for large text). The theme colours already pass on `--bg`, `--surface`, `--surface-2`; `--text-faint` is only allowed on `--bg` and `--surface`.
- Visible focus on every interactive element, including the sort buttons, chips, select, search, close button and rows.
- The pane has one `<h2>`. Do not add `<main>` (the shell has it).
- No `console` output, no network requests, no `dangerouslySetInnerHTML`.

## data-testid reference (all of them are read by the checks)

| Test id | Element |
|---|---|
| `usage-pane` | the pane `<section>` |
| `usage-count` | count line: `{shown} of {total} runs` (ready state) |
| `usage-loading` | loading state, text `Loading usage data` |
| `usage-error` | error state box (`role="alert"`) |
| `usage-retry` | Retry `<button>` inside the error box |
| `usage-empty` | empty state box |
| `usage-no-match` | no-match box (filters left zero rows) |
| `usage-clear-filters` | `Clear filters` button inside the no-match box |
| `usage-sparkline` | the `<svg>` |
| `spark-line` | one `<path>` per drawn model, with `data-model` |
| `usage-legend` | the legend `<ul>` |
| `legend-item` | one `<li>` per drawn model, with `data-model` |
| `filter-model` | the model `<select>` |
| `filter-search` | the search `<input>` |
| `chip-done`, `chip-failed`, `chip-stopped` | status chip buttons |
| `usage-table` | the `<table>` |
| `th-task`, `th-model`, `th-status`, `th-minutes`, `th-tokens`, `th-cost` | the `<th>` of each column (carries `aria-sort`) |
| `sort-task`, `sort-model`, `sort-status`, `sort-minutes`, `sort-tokens`, `sort-cost` | the sort `<button>` inside each `<th>` |
| `run-row` | each body `<tr>`, with `data-run-id` |
| `cell-task`, `cell-model`, `cell-status`, `cell-minutes`, `cell-tokens`, `cell-cost` | the body cells of each row |
| `totals-row` | the `<tr>` in `<tfoot>` |
| `totals-count`, `totals-minutes`, `totals-tokens`, `totals-cost` | the totals cells |
| `run-drawer` | the drawer `<aside>` |
| `drawer-title`, `drawer-close` | drawer title and close button |
| `drawer-model`, `drawer-route`, `drawer-status`, `drawer-started`, `drawer-minutes`, `drawer-tokens-in`, `drawer-tokens-out`, `drawer-cost` | drawer values |

## Done when

- `npm test` passes (type check, no errors; unused variables and parameters are errors).
- `npm run build` passes.
- Open the app (`npm run dev`) at 1280x800 and try the default view, `?state=loading`, `?state=error`, `?state=empty`, a sort, a filter that matches nothing, and the drawer. The result should look like a finished product, not a demo.

Test command: `npm test`
