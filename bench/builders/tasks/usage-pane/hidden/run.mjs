#!/usr/bin/env node
// Hidden checks for the usage-pane task.
// node hidden/run.mjs --ws <project dir> --out <result.json> [--shots <dir>]
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const started = Date.now();

// ---- args -------------------------------------------------------------
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const WS = path.resolve(arg("--ws") ?? ".");
const OUT = path.resolve(arg("--out") ?? "hidden-result.json");
const SHOTS = arg("--shots") ? path.resolve(arg("--shots")) : null;

const TOTAL_BUDGET_MS = 170_000; // hard stop; the contract allows 180 s
const CHECK_TIMEOUT_MS = 20_000;
const runs = JSON.parse(fs.readFileSync(path.join(here, "runs.json"), "utf8"));

// ---- the check list ---------------------------------------------------
const checks = [];
const check = (id, group, title, fn, opts = {}) => checks.push({ id, group, title, fn, ...opts });
const results = new Map(); // id -> { status, error }
const shots = [];
let buildOk = false;

function writeResult() {
  const tests = checks.map((c) => {
    const r = results.get(c.id) ?? { status: "failed", error: "not run (out of time)" };
    return { id: c.id, title: c.title, group: c.group, status: r.status, error: r.error ?? null };
  });
  const passed = tests.filter((t) => t.status === "passed").length;
  const total = tests.length;
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        total,
        passed,
        failed: total - passed,
        passRate: total ? Math.round((passed / total) * 10000) / 10000 : 0,
        durationMs: Date.now() - started,
        buildOk,
        tests,
        shots,
      },
      null,
      2,
    ),
  );
}

const watchdog = setTimeout(() => {
  writeResult();
  process.exit(0);
}, TOTAL_BUDGET_MS);
process.on("uncaughtException", (e) => console.error("uncaught:", e?.message ?? e));
process.on("unhandledRejection", (e) => console.error("unhandled:", e?.message ?? e));

// ---- expected values, computed from hidden/runs.json ------------------
const MODELS = [...new Set(runs.map((r) => r.model))].sort((a, b) => a.localeCompare(b, "en"));
const STATUSES = ["done", "failed", "stopped"];
const tok = (r) => r.tokensIn + r.tokensOut;
const fmtMin = (n) => n.toFixed(1);
const fmtTok = (n) => Math.round(n).toLocaleString("en-US");
const fmtCost = (n) => `$${n.toFixed(3)}`;
const fmtStarted = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const cmpFor = {
  task: (a, b) => a.task.localeCompare(b.task, "en", { sensitivity: "base" }),
  model: (a, b) => a.model.localeCompare(b.model, "en", { sensitivity: "base" }),
  status: (a, b) => a.status.localeCompare(b.status, "en", { sensitivity: "base" }),
  minutes: (a, b) => a.minutes - b.minutes,
  tokens: (a, b) => tok(a) - tok(b),
  cost: (a, b) => a.costUsd - b.costUsd,
};
function expected({ model = "", statuses = [], q = "", sort = null } = {}) {
  const needle = q.trim().toLowerCase();
  const rows = runs.filter(
    (r) => (!model || r.model === model) && (!statuses.length || statuses.includes(r.status)) && (!needle || r.task.toLowerCase().includes(needle)),
  );
  if (sort) {
    const sign = sort.dir === "asc" ? 1 : -1;
    rows.sort((a, b) => sign * cmpFor[sort.key](a, b) || a.id.localeCompare(b.id));
  }
  return rows;
}
const totalsOf = (rows) => ({
  count: `${rows.length} runs`,
  minutes: fmtMin(rows.reduce((s, r) => s + r.minutes, 0)),
  tokens: fmtTok(rows.reduce((s, r) => s + tok(r), 0)),
  cost: fmtCost(rows.reduce((s, r) => s + r.costUsd, 0)),
});
function dayCount(rows) {
  const days = rows.map((r) => r.startedAt.slice(0, 10)).sort();
  return (Date.parse(days[days.length - 1]) - Date.parse(days[0])) / 86_400_000 + 1;
}

// ---- assertion helpers --------------------------------------------------
const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}
function same(actual, want, label) {
  const a = JSON.stringify(actual);
  const w = JSON.stringify(want);
  if (a !== w) {
    const cut = (s) => (s.length > 160 ? `${s.slice(0, 160)}...` : s);
    throw new Error(`${label}: got ${cut(a)}, want ${cut(w)}`);
  }
}

// ---- page helpers ----------------------------------------------------------
const ROW = '[data-testid="run-row"]';
const tid = (id) => `[data-testid="${id}"]`;
let base = "";
let missCount = 0;
const consoleErrors = [];
const badRequests = [];
const failedResponses = [];
let requestCount = 0;

async function open(page, query = "", { rows = true } = {}) {
  await page.goto(`${base}/${query}`, { waitUntil: "domcontentloaded", timeout: 8000 });
  if (!rows) return;
  try {
    await page.waitForSelector(ROW, { timeout: missCount >= 2 ? 1800 : 3500 });
    missCount = 0;
  } catch {
    missCount++;
    throw new Error("no run rows (data-testid=run-row) appeared after loading");
  }
}
const rowIds = (page) => page.$$eval(ROW, (els) => els.map((e) => e.getAttribute("data-run-id")));
const col = (page, testid) => page.$$eval(tid(testid), (els) => els.map((e) => e.textContent.replace(/\s+/g, " ").trim()));
const text = async (page, testid) => norm(await page.locator(tid(testid)).first().textContent());
const activeRowId = (page) => page.evaluate(() => document.activeElement?.closest?.('[data-testid="run-row"]')?.getAttribute("data-run-id") ?? null);
const ariaSorts = (page) =>
  page.evaluate(() => Object.fromEntries(["task", "model", "status", "minutes", "tokens", "cost"].map((k) => [k, document.querySelector(`[data-testid="th-${k}"]`)?.getAttribute("aria-sort") ?? null])));
const idsOf = (rows) => rows.map((r) => r.id);
async function sortBy(page, key, times = 1) {
  for (let i = 0; i < times; i++) await page.click(tid(`sort-${key}`));
}
async function visible(page, testid) {
  return page.locator(tid(testid)).first().isVisible();
}

// ---- 1. render ------------------------------------------------------------------
check("render-pane", "render", "Pane renders heading and 40 run rows", async ({ page }) => {
  await open(page);
  ok(await visible(page, "usage-pane"), "usage-pane not visible");
  same(await page.locator(`${tid("usage-pane")} h2`).first().textContent().then(norm), "Usage", "h2 text");
  same((await rowIds(page)).length, 40, "row count");
  ok(await visible(page, "usage-table"), "usage-table not visible");
});

check("render-columns", "render", "Six column headers with sort buttons", async ({ page }) => {
  await open(page);
  const labels = await page.$$eval("thead th", (ths) =>
    ths.map((th) => {
      const c = th.cloneNode(true);
      c.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
      return c.textContent.replace(/\s+/g, " ").trim();
    }),
  );
  same(labels, ["Task", "Model", "Status", "Minutes", "Tokens", "Cost"], "header labels");
  for (const k of ["task", "model", "status", "minutes", "tokens", "cost"]) {
    const tag = await page.locator(tid(`sort-${k}`)).evaluate((e) => e.tagName).catch(() => null);
    same(tag, "BUTTON", `sort-${k} element`);
    ok(await page.locator(`${tid(`th-${k}`)} ${tid(`sort-${k}`)}`).count(), `sort-${k} must be inside th-${k}`);
  }
});

check("render-rows", "render", "Default order is the fixture order; row cells carry task, model, status", async ({ page }) => {
  await open(page);
  same(await rowIds(page), idsOf(runs), "default row order");
  same(await col(page, "cell-task"), runs.map((r) => r.task), "cell-task");
  same(await col(page, "cell-model"), runs.map((r) => r.model), "cell-model");
  same(await col(page, "cell-status"), runs.map((r) => r.status), "cell-status");
  const s = await ariaSorts(page);
  ok(Object.values(s).every((v) => v === null || v === "none"), `no header should be sorted by default, got ${JSON.stringify(s)}`);
});

check("render-sparkline", "render", "Sparkline: one line per model, one point per day, legend, above the table", async ({ page }) => {
  await open(page);
  ok(await visible(page, "usage-sparkline"), "usage-sparkline not visible");
  const meta = await page.locator(tid("usage-sparkline")).evaluate((e) => ({ tag: e.tagName.toLowerCase(), role: e.getAttribute("role"), label: e.getAttribute("aria-label") }));
  same(meta.tag, "svg", "sparkline element");
  ok(meta.role === "img" && meta.label, "sparkline needs role=img and an aria-label");
  const lines = await page.$$eval(tid("spark-line"), (els) => els.map((e) => ({ model: e.getAttribute("data-model"), d: e.getAttribute("d") ?? "" })));
  same(lines.map((l) => l.model).sort(), MODELS, "spark-line data-model values");
  const days = dayCount(runs);
  for (const l of lines) {
    const n = (l.d.match(/-?\d+(?:\.\d+)?/g) ?? []).length / 2;
    same(n, days, `points in path for ${l.model}`);
  }
  const legend = await col(page, "legend-item");
  same(legend.length, 3, "legend items");
  for (const m of MODELS) ok(legend.some((t) => t.includes(m)), `legend lacks ${m}`);
  const [s, t] = await Promise.all([page.locator(tid("usage-sparkline")).boundingBox(), page.locator(tid("usage-table")).boundingBox()]);
  ok(s && t && s.y + s.height <= t.y + 1, "sparkline must sit above the table");
  ok(s.height >= 24 && s.width >= 200, `sparkline too small (${Math.round(s.width)}x${Math.round(s.height)})`);
});

// ---- 2. sort ---------------------------------------------------------------------
check("sort-text-asc", "sort", "Click Task header: ascending order and aria-sort", async ({ page }) => {
  await open(page);
  await sortBy(page, "task");
  same(await rowIds(page), idsOf(expected({ sort: { key: "task", dir: "asc" } })), "task asc order");
  const s = await ariaSorts(page);
  same(s.task, "ascending", "aria-sort on th-task");
  for (const k of ["model", "status", "minutes", "tokens", "cost"]) ok(s[k] === null || s[k] === "none", `th-${k} must not be sorted`);
});

check("sort-toggle", "sort", "Second click sorts descending, third click ascending again", async ({ page }) => {
  await open(page);
  await sortBy(page, "task", 2);
  same(await rowIds(page), idsOf(expected({ sort: { key: "task", dir: "desc" } })), "task desc order");
  same((await ariaSorts(page)).task, "descending", "aria-sort after 2nd click");
  await sortBy(page, "task");
  same((await ariaSorts(page)).task, "ascending", "aria-sort after 3rd click");
  same(await rowIds(page), idsOf(expected({ sort: { key: "task", dir: "asc" } })), "task asc order again");
});

check("sort-numeric", "sort", "Numeric columns sort by value (minutes, tokens, cost)", async ({ page }) => {
  await open(page);
  await sortBy(page, "minutes");
  same(await rowIds(page), idsOf(expected({ sort: { key: "minutes", dir: "asc" } })), "minutes asc");
  await sortBy(page, "tokens", 2);
  same(await rowIds(page), idsOf(expected({ sort: { key: "tokens", dir: "desc" } })), "tokens desc (in + out)");
  await sortBy(page, "cost");
  same(await rowIds(page), idsOf(expected({ sort: { key: "cost", dir: "asc" } })), "cost asc (ties keep id order)");
});

check("sort-switch-column", "sort", "Switching column resets to ascending and moves aria-sort", async ({ page }) => {
  await open(page);
  await sortBy(page, "cost", 2);
  same((await ariaSorts(page)).cost, "descending", "cost desc");
  await sortBy(page, "minutes");
  const s = await ariaSorts(page);
  same(s.minutes, "ascending", "new column starts ascending");
  ok(s.cost === null || s.cost === "none", "old column must lose aria-sort");
  same(await rowIds(page), idsOf(expected({ sort: { key: "minutes", dir: "asc" } })), "minutes asc order");
});

check("sort-model-status", "sort", "Model and Status sort alphabetically with id tie-break", async ({ page }) => {
  await open(page);
  await sortBy(page, "model");
  same(await rowIds(page), idsOf(expected({ sort: { key: "model", dir: "asc" } })), "model asc");
  await sortBy(page, "status", 2);
  same(await rowIds(page), idsOf(expected({ sort: { key: "status", dir: "desc" } })), "status desc");
});

// ---- 3. filter ---------------------------------------------------------------------
check("filter-model", "filter", "Model select lists All models plus sorted ids and filters rows", async ({ page }) => {
  await open(page);
  const opts = await page.$$eval(`${tid("filter-model")} option`, (os) => os.map((o) => ({ v: o.value, t: o.textContent.trim() })));
  same(opts, [{ v: "", t: "All models" }, ...MODELS.map((m) => ({ v: m, t: m }))], "select options");
  for (const m of MODELS) {
    await page.selectOption(tid("filter-model"), m);
    same(await rowIds(page), idsOf(expected({ model: m })), `rows for ${m}`);
  }
  await page.selectOption(tid("filter-model"), "");
  same((await rowIds(page)).length, 40, "rows after All models");
});

check("filter-status-chips", "filter", "Status chips toggle with aria-pressed; several chips combine as OR", async ({ page }) => {
  await open(page);
  for (const s of STATUSES) same(await page.getAttribute(tid(`chip-${s}`), "aria-pressed"), "false", `chip-${s} initial`);
  await page.click(tid("chip-failed"));
  same(await page.getAttribute(tid("chip-failed"), "aria-pressed"), "true", "chip-failed pressed");
  same(await rowIds(page), idsOf(expected({ statuses: ["failed"] })), "failed only");
  await page.click(tid("chip-stopped"));
  same(await rowIds(page), idsOf(expected({ statuses: ["failed", "stopped"] })), "failed or stopped");
  await page.click(tid("chip-failed"));
  same(await page.getAttribute(tid("chip-failed"), "aria-pressed"), "false", "chip-failed released");
  same(await rowIds(page), idsOf(expected({ statuses: ["stopped"] })), "stopped only");
  await page.click(tid("chip-stopped"));
  same((await rowIds(page)).length, 40, "no chip pressed shows all");
});

check("filter-search", "filter", "Search matches task titles, ignores case and outer spaces", async ({ page }) => {
  await open(page);
  await page.fill(tid("filter-search"), "RETRY");
  same(await rowIds(page), idsOf(expected({ q: "retry" })), "search RETRY");
  ok(expected({ q: "retry" }).length >= 2, "fixture sanity");
  await page.fill(tid("filter-search"), "  usage pane ");
  same(await rowIds(page), idsOf(expected({ q: "usage pane" })), "search with spaces");
  await page.fill(tid("filter-search"), "");
  same((await rowIds(page)).length, 40, "cleared search");
});

check("filter-combined", "filter", "Model, status and search combine with AND; count line updates", async ({ page }) => {
  await open(page);
  const want = expected({ model: "deepseek/deepseek-flash", statuses: ["done"], q: "s" });
  ok(want.length >= 3 && want.length < 18, `fixture sanity (${want.length})`);
  await page.selectOption(tid("filter-model"), "deepseek/deepseek-flash");
  await page.click(tid("chip-done"));
  await page.fill(tid("filter-search"), "s");
  same(await rowIds(page), idsOf(want), "combined rows");
  same(await text(page, "usage-count"), `${want.length} of 40 runs`, "usage-count");
});

check("filter-keeps-sort", "filter", "Filtering keeps the active sort", async ({ page }) => {
  await open(page);
  await sortBy(page, "cost", 2);
  await page.click(tid("chip-done"));
  same(await rowIds(page), idsOf(expected({ statuses: ["done"], sort: { key: "cost", dir: "desc" } })), "done, cost desc");
  same((await ariaSorts(page)).cost, "descending", "aria-sort kept");
});

check("filter-no-match", "filter", "No-match state text, then Clear filters resets everything", async ({ page }) => {
  await open(page);
  await page.selectOption(tid("filter-model"), MODELS[0]);
  await page.click(tid("chip-failed"));
  await page.fill(tid("filter-search"), "zzzz-nothing");
  await page.waitForSelector(tid("usage-no-match"));
  const t = await text(page, "usage-no-match");
  ok(t.includes("No runs match these filters"), `no-match title missing: ${t}`);
  ok(t.includes("Clear a filter or search for a different task title."), `no-match hint missing: ${t}`);
  same(await page.locator(tid("usage-table")).count(), 0, "table hidden when nothing matches");
  same(await text(page, "usage-count"), "0 of 40 runs", "usage-count");
  ok(await visible(page, "filter-search"), "controls must stay visible so the user can recover");
  await page.click(tid("usage-clear-filters"));
  await page.waitForSelector(ROW);
  same((await rowIds(page)).length, 40, "rows after clear");
  same(await page.inputValue(tid("filter-model")), "", "model reset");
  same(await page.inputValue(tid("filter-search")), "", "search reset");
  for (const s of STATUSES) same(await page.getAttribute(tid(`chip-${s}`), "aria-pressed"), "false", `chip-${s} reset`);
});

check("filter-sparkline", "filter", "Sparkline follows the filtered rows", async ({ page }) => {
  await open(page);
  const m = "anthropic/claude-sonnet";
  await page.selectOption(tid("filter-model"), m);
  const lines = await page.$$eval(tid("spark-line"), (els) => els.map((e) => ({ model: e.getAttribute("data-model"), d: e.getAttribute("d") ?? "" })));
  same(lines.map((l) => l.model), [m], "only the filtered model has a line");
  same((lines[0].d.match(/-?\d+(?:\.\d+)?/g) ?? []).length / 2, dayCount(expected({ model: m })), "points = days between first and last filtered run");
  const legend = await col(page, "legend-item");
  same(legend.length, 1, "legend items");
});

// ---- 4. totals ----------------------------------------------------------------------
check("totals-all", "totals", "Totals row sums all 40 rows", async ({ page }) => {
  await open(page);
  ok(await visible(page, "totals-row"), "totals-row not visible");
  const t = totalsOf(runs);
  same(await text(page, "totals-count"), t.count, "totals-count");
  same(await text(page, "totals-minutes"), t.minutes, "totals-minutes");
  same(await text(page, "totals-tokens"), t.tokens, "totals-tokens");
  same(await text(page, "totals-cost"), t.cost, "totals-cost");
});

check("totals-filtered", "totals", "Totals follow every filter", async ({ page }) => {
  await open(page);
  await page.selectOption(tid("filter-model"), "meta/muse-ember-1.1");
  await page.click(tid("chip-done"));
  let t = totalsOf(expected({ model: "meta/muse-ember-1.1", statuses: ["done"] }));
  same([await text(page, "totals-count"), await text(page, "totals-minutes"), await text(page, "totals-tokens"), await text(page, "totals-cost")], [t.count, t.minutes, t.tokens, t.cost], "model+status totals");
  await page.fill(tid("filter-search"), "a");
  t = totalsOf(expected({ model: "meta/muse-ember-1.1", statuses: ["done"], q: "a" }));
  same([await text(page, "totals-count"), await text(page, "totals-minutes"), await text(page, "totals-tokens"), await text(page, "totals-cost")], [t.count, t.minutes, t.tokens, t.cost], "model+status+search totals");
});

// ---- 5. format -----------------------------------------------------------------------
check("format-cells", "format", "Minutes 1 dp, tokens with separators (in+out), cost $0.000", async ({ page }) => {
  await open(page);
  same(await col(page, "cell-minutes"), runs.map((r) => fmtMin(r.minutes)), "cell-minutes");
  same(await col(page, "cell-tokens"), runs.map((r) => fmtTok(tok(r))), "cell-tokens");
  same(await col(page, "cell-cost"), runs.map((r) => fmtCost(r.costUsd)), "cell-cost");
});

check("format-drawer", "format", "Click opens the drawer with every field formatted; close button closes it", async ({ page }) => {
  await open(page);
  const r = runs[6];
  await page.click(`${ROW}[data-run-id="${r.id}"]`);
  await page.waitForSelector(tid("run-drawer"));
  same(await text(page, "drawer-title"), r.task, "drawer-title");
  same(
    {
      model: await text(page, "drawer-model"),
      route: await text(page, "drawer-route"),
      status: await text(page, "drawer-status"),
      started: await text(page, "drawer-started"),
      minutes: await text(page, "drawer-minutes"),
      tokensIn: await text(page, "drawer-tokens-in"),
      tokensOut: await text(page, "drawer-tokens-out"),
      cost: await text(page, "drawer-cost"),
    },
    { model: r.model, route: r.route, status: r.status, started: fmtStarted(r.startedAt), minutes: fmtMin(r.minutes), tokensIn: fmtTok(r.tokensIn), tokensOut: fmtTok(r.tokensOut), cost: fmtCost(r.costUsd) },
    "drawer fields",
  );
  await page.click(tid("drawer-close"));
  await page.waitForSelector(tid("run-drawer"), { state: "detached" });
  same(await activeRowId(page), r.id, "focus returns to the row after the close button");
});

// ---- 6. states --------------------------------------------------------------------------
check("states-loading", "states", "Loading state shows first, then the table", async ({ page }) => {
  await open(page, "", { rows: false });
  // One atomic read: under load the 700 ms loading window must not slip between two calls.
  const snap = await page
    .waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="usage-loading"]');
        return el ? { text: el.textContent.replace(/\s+/g, " ").trim(), rows: document.querySelectorAll('[data-testid="run-row"]').length } : null;
      },
      null,
      { timeout: 2500 },
    )
    .then((h) => h.jsonValue());
  same(snap.text, "Loading usage data", "loading text");
  same(snap.rows, 0, "no rows while loading");
  await page.waitForSelector(ROW, { timeout: 4000 });
  same(await page.locator(tid("usage-loading")).count(), 0, "loading gone after data");
});

check("states-loading-forced", "states", "?state=loading stays in the loading state", async ({ page }) => {
  await open(page, "?state=loading", { rows: false });
  await page.waitForSelector(tid("usage-loading"), { timeout: 2500 });
  await page.waitForTimeout(1500);
  ok(await visible(page, "usage-loading"), "loading state vanished");
  same(await page.locator(tid("usage-table")).count(), 0, "no table while loading");
  same(await page.locator(tid("usage-error")).count(), 0, "no error while loading");
});

check("states-error", "states", "?state=error shows the message and a Retry button", async ({ page }) => {
  await open(page, "?state=error", { rows: false });
  await page.waitForSelector(tid("usage-error"), { timeout: 3000 });
  const t = await text(page, "usage-error");
  ok(t.includes("Could not load usage data"), `error title missing: ${t}`);
  ok(t.includes("The usage service did not respond. Check your connection and try again."), `error detail missing: ${t}`);
  same(await text(page, "usage-retry"), "Retry", "retry button text");
  same(await page.locator(tid("usage-retry")).evaluate((e) => e.tagName), "BUTTON", "retry element");
  same(await page.locator(tid("usage-error")).getAttribute("role"), "alert", "error role");
  same(await page.locator(tid("usage-table")).count(), 0, "no table in error state");
});

check("states-retry", "states", "Retry reloads: loading, then data (error-once) or the error again", async ({ page }) => {
  await open(page, "?state=error-once", { rows: false });
  await page.waitForSelector(tid("usage-error"), { timeout: 3000 });
  await page.click(tid("usage-retry"));
  await page.waitForSelector(tid("usage-loading"), { timeout: 1500 });
  await page.waitForSelector(ROW, { timeout: 4000 });
  same((await rowIds(page)).length, 40, "rows after retry");
  same(await page.locator(tid("usage-error")).count(), 0, "error gone");
  await open(page, "?state=error", { rows: false });
  await page.waitForSelector(tid("usage-error"), { timeout: 3000 });
  await page.click(tid("usage-retry"));
  await page.waitForSelector(tid("usage-loading"), { timeout: 1500 });
  await page.waitForSelector(tid("usage-error"), { timeout: 3000 });
});

check("states-empty", "states", "?state=empty shows the empty message, no table", async ({ page }) => {
  await open(page, "?state=empty", { rows: false });
  await page.waitForSelector(tid("usage-empty"), { timeout: 3500 });
  const t = await text(page, "usage-empty");
  ok(t.includes("No runs yet"), `empty title missing: ${t}`);
  ok(t.includes("Builder runs appear here after the first delegate finishes."), `empty hint missing: ${t}`);
  same(await page.locator(tid("usage-table")).count(), 0, "no table when empty");
  same(await page.locator(tid("usage-error")).count(), 0, "no error when empty");
});

// ---- 7. keyboard --------------------------------------------------------------------------
check("kb-roving-tabindex", "keyboard", "Exactly one row is tabbable; arrows move it", async ({ page }) => {
  await open(page);
  const tabs = () => page.$$eval(ROW, (els) => els.map((e) => e.getAttribute("tabindex")));
  let t = await tabs();
  same(t.filter((v) => v === "0").length, 1, "rows with tabindex 0");
  same(t[0], "0", "first row is tabbable initially");
  ok(t.every((v) => v === "0" || v === "-1"), "other rows need tabindex -1");
  await page.focus(`${ROW}:nth-child(1)`);
  await page.keyboard.press("ArrowDown");
  t = await tabs();
  same([t[0], t[1]], ["-1", "0"], "tabindex after ArrowDown");
});

check("kb-arrows", "keyboard", "ArrowUp/ArrowDown move focus between rows and stop at both ends", async ({ page }) => {
  await open(page);
  const ids = idsOf(runs);
  await page.focus(`${ROW}:nth-child(1)`);
  same(await activeRowId(page), ids[0], "start");
  await page.keyboard.press("ArrowDown");
  same(await activeRowId(page), ids[1], "down 1");
  await page.keyboard.press("ArrowDown");
  same(await activeRowId(page), ids[2], "down 2");
  await page.keyboard.press("ArrowUp");
  same(await activeRowId(page), ids[1], "up 1");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  same(await activeRowId(page), ids[0], "stays on the first row");
  for (let i = 0; i < 45; i++) await page.keyboard.press("ArrowDown");
  same(await activeRowId(page), ids[39], "stays on the last row");
});

check("kb-enter-opens-drawer", "keyboard", "Enter opens the drawer for the focused row and moves focus into it", async ({ page }) => {
  await open(page);
  await page.focus(`${ROW}:nth-child(1)`);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForSelector(tid("run-drawer"));
  same(await text(page, "drawer-title"), runs[2].task, "drawer shows the focused row");
  const inside = await page.evaluate(() => !!document.activeElement?.closest('[data-testid="run-drawer"]'));
  ok(inside, "focus must move into the drawer");
});

check("kb-escape-returns-focus", "keyboard", "Escape closes the drawer and returns focus to its row", async ({ page }) => {
  await open(page);
  await sortBy(page, "cost", 2); // a re-sorted table must still return focus to the right row
  const ids = await rowIds(page);
  await page.focus(`${ROW}:nth-child(1)`);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForSelector(tid("run-drawer"));
  await page.keyboard.press("Escape");
  await page.waitForSelector(tid("run-drawer"), { state: "detached" });
  same(await activeRowId(page), ids[1], "focused row after Escape");
  await page.keyboard.press("ArrowDown");
  same(await activeRowId(page), ids[2], "arrows keep working after the drawer closed");
});

// ---- 8. a11y ----------------------------------------------------------------------------------
check("a11y-semantics", "a11y", "Table, columnheaders, labelled select and search, chip buttons", async ({ page }) => {
  await open(page);
  same(await page.getByRole("table").count(), 1, "tables");
  same(await page.getByRole("columnheader").count(), 6, "column headers");
  same(await page.getByRole("combobox", { name: /model/i }).count(), 1, "model select by accessible name");
  ok((await page.getByRole("searchbox", { name: /search/i }).count()) + (await page.getByRole("textbox", { name: /search/i }).count()) >= 1, "search input needs an accessible name containing 'search'");
  for (const s of STATUSES) same(await page.getByRole("button", { name: new RegExp(`^${s}$`, "i"), pressed: false }).count(), 1, `chip ${s} as a toggle button`);
  same(await page.getByRole("main").count(), 1, "one main landmark");
  ok((await page.locator("tbody tr[tabindex]").count()) === 40, "rows should be focusable");
});

check("a11y-focus-visible", "a11y", "Focused row and header button show a visible focus indicator", async ({ page }) => {
  await open(page);
  await page.focus(`${ROW}:nth-child(1)`);
  await page.keyboard.press("ArrowDown");
  const probe = (sel) =>
    page.evaluate((s) => {
      const el = document.querySelector(s);
      el.focus();
      const cs = getComputedStyle(el);
      return { outline: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0, shadow: cs.boxShadow !== "none", focused: document.activeElement === el };
    }, sel);
  for (const sel of [`${ROW}:nth-child(2)`, tid("sort-task"), tid("chip-done"), tid("filter-search")]) {
    const r = await probe(sel);
    ok(r.focused, `${sel} did not take focus`);
    ok(r.outline || r.shadow, `${sel} shows no focus indicator`);
  }
});

check("a11y-contrast", "a11y", "Text contrast is at least 4.5:1 (3:1 for large text)", async ({ page }) => {
  await open(page);
  const scan = () =>
    page.evaluate(() => {
      const num = (s) => s.match(/-?\d*\.?\d+(?:e-?\d+)?/g).map(Number);
      const parse = (c) => {
        if (c.startsWith("color(")) {
          const n = num(c.replace(/^color\(\s*\S+/, ""));
          return { r: n[0] * 255, g: n[1] * 255, b: n[2] * 255, a: n.length > 3 ? n[3] : 1 };
        }
        const n = num(c);
        return { r: n[0], g: n[1], b: n[2], a: n.length > 3 ? n[3] : 1 };
      };
      const over = (top, bottom) => {
        const a = top.a + bottom.a * (1 - top.a);
        const mix = (k) => (top[k] * top.a + bottom[k] * bottom.a * (1 - top.a)) / (a || 1);
        return { r: mix("r"), g: mix("g"), b: mix("b"), a };
      };
      const lum = ({ r, g, b }) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const bgOf = (el) => {
        const layers = [];
        for (let e = el; e; e = e.parentElement) {
          const c = parse(getComputedStyle(e).backgroundColor);
          if (c.a > 0) layers.push(c);
          if (c.a >= 0.999) break;
        }
        return layers.reduceRight((acc, l) => over(l, acc), { r: 255, g: 255, b: 255, a: 1 });
      };
      let worst = { ratio: 99, who: "" };
      let seen = 0;
      for (const el of document.body.querySelectorAll("*")) {
        if (["SCRIPT", "STYLE", "OPTION", "OPTGROUP"].includes(el.tagName)) continue;
        const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
        const r = el.getBoundingClientRect();
        if (!own || r.width === 0 || r.height === 0) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.opacity === "0") continue;
        const fg = over(parse(cs.color), bgOf(el));
        const bg = bgOf(el);
        const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
        const size = parseFloat(cs.fontSize);
        const large = size >= 24 || (size >= 18.66 && parseInt(cs.fontWeight, 10) >= 700);
        const need = large ? 3 : 4.5;
        seen++;
        const score = ratio / need;
        if (score < worst.ratio) worst = { ratio: score, who: `${el.tagName.toLowerCase()} "${el.textContent.trim().slice(0, 30)}" is ${ratio.toFixed(2)}:1, needs ${need}:1` };
      }
      return { seen, worst };
    });
  let r = await scan();
  ok(r.seen > 30, `too little text to judge (${r.seen} elements)`);
  ok(r.worst.ratio >= 1, `low contrast: ${r.worst.who}`);
  await page.click(`${ROW}:nth-child(2)`);
  await page.waitForSelector(tid("run-drawer"));
  r = await scan();
  ok(r.worst.ratio >= 1, `low contrast with drawer open: ${r.worst.who}`);
});

check("a11y-drawer-dialog", "a11y", "Drawer is a labelled dialog with a named close button", async ({ page }) => {
  await open(page);
  await page.focus(`${ROW}:nth-child(1)`);
  await page.keyboard.press("Enter");
  await page.waitForSelector(tid("run-drawer"));
  const info = await page.locator(tid("run-drawer")).evaluate((el) => {
    const label = el.getAttribute("aria-labelledby");
    const target = label ? document.getElementById(label.split(" ")[0]) : null;
    return { role: el.getAttribute("role"), tag: el.tagName, labelText: target?.textContent.trim() ?? null, ariaLabel: el.getAttribute("aria-label") };
  });
  ok(info.role === "dialog" || info.tag === "DIALOG", `drawer needs role=dialog (got ${info.role ?? info.tag})`);
  same(info.labelText ?? info.ariaLabel, runs[0].task, "dialog accessible name");
  same(await page.locator(tid("run-drawer")).getByRole("button", { name: /close/i }).count(), 1, "close button with accessible name");
});

check("a11y-no-console-errors", "a11y", "No console errors or uncaught exceptions in any state", async ({ page }) => {
  const before = consoleErrors.length;
  await open(page);
  await page.fill(tid("filter-search"), "retry");
  await page.focus(`${ROW}:nth-child(1)`);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  for (const q of ["?state=empty", "?state=error", "?state=loading"]) {
    await open(page, q, { rows: false });
    await page.waitForTimeout(900);
  }
  const all = consoleErrors.slice(0);
  ok(all.length === 0, `${all.length} console error(s) (${before} before this check): ${all.slice(0, 2).join(" | ").slice(0, 300)}`);
}, { tail: true });

check("a11y-no-external-network", "a11y", "No network request leaves the local server; none fails", async ({ page }) => {
  await open(page);
  ok(requestCount > 0, "no requests recorded");
  ok(badRequests.length === 0, `requests outside the server: ${badRequests.slice(0, 3).join(", ")}`);
  ok(failedResponses.length === 0, `failed responses: ${failedResponses.slice(0, 3).join(", ")}`);
}, { tail: true });

// ---- screenshots -------------------------------------------------------------------------------------
async function takeShots(browser) {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: "UTC", locale: "en-US", reducedMotion: "reduce", deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.setDefaultTimeout(2500);
  const snap = async (name) => {
    try {
      await page.evaluate(() => document.fonts?.ready).catch(() => {});
      await page.waitForTimeout(150);
      const file = path.join(SHOTS, name);
      await page.screenshot({ path: file });
      shots.push(file);
    } catch (e) {
      console.error(`shot ${name} failed:`, String(e.message).split("\n")[0]);
    }
  };
  const step = async (fn) => {
    try {
      await fn();
    } catch (e) {
      console.error("shot step:", String(e.message).split("\n")[0]);
    }
  };
  await step(() => open(page));
  await snap("01-default.png");
  await step(async () => {
    await sortBy(page, "cost", 2);
    await page.mouse.move(640, 30);
  });
  await snap("02-sorted-cost-desc.png");
  await step(async () => {
    await open(page);
    await page.selectOption(tid("filter-model"), "meta/muse-ember-1.1");
    await page.click(tid("chip-failed"));
    await page.click(tid("chip-stopped"));
    await page.fill(tid("filter-search"), "zzzz");
    await page.waitForTimeout(150);
  });
  await snap("03-filtered-empty.png");
  await step(async () => {
    await open(page);
    await page.focus(`${ROW}:nth-child(1)`);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForSelector(tid("run-drawer"));
    await page.waitForTimeout(250);
  });
  await snap("04-drawer-open.png");
  await step(async () => {
    await open(page, "?state=error", { rows: false });
    await page.waitForSelector(tid("usage-error"), { timeout: 3000 });
  });
  await snap("05-error-state.png");
  await ctx.close().catch(() => {});
}

// ---- main ---------------------------------------------------------------------------------------------------
function runBuild() {
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", "build"], { cwd: WS, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, CI: "1" } });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      resolve({ ok: false, log: `${log}\nbuild timed out` });
    }, 90_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, log: String(e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, log });
    });
  });
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".png": "image/png", ".ico": "image/x-icon" };
function serve(dir) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      try {
        const u = new URL(req.url, "http://x");
        let rel = decodeURIComponent(u.pathname);
        if (rel.endsWith("/")) rel += "index.html";
        let file = path.join(dir, path.normalize(rel));
        if (!file.startsWith(dir)) throw new Error("outside");
        if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
          if (path.extname(rel)) {
            res.writeHead(404).end("not found");
            return;
          }
          file = path.join(dir, "index.html");
        }
        res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
        fs.createReadStream(file).pipe(res);
      } catch {
        res.writeHead(400).end("bad request");
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function loadPlaywright() {
  const candidates = [path.resolve(here, "../../../../node_modules/playwright/index.mjs"), "/Users/purabola/code/foreman-mcp/bench/node_modules/playwright/index.mjs"];
  for (const c of candidates) if (fs.existsSync(c)) return import(pathToFileURL(c).href);
  return import("playwright");
}

async function main() {
  const failAll = (msg) => {
    for (const c of checks) results.set(c.id, { status: "failed", error: msg });
  };
  const build = await runBuild();
  const dist = path.join(WS, "dist");
  buildOk = build.ok && fs.existsSync(path.join(dist, "index.html"));
  if (!buildOk) {
    const lines = build.log.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
    const at = Math.max(0, lines.findIndex((l) => /error/i.test(l)));
    const first = lines.slice(at, at + 3).join(" ") || "no output";
    failAll(`build failed: ${first.slice(0, 300)}`);
    return;
  }
  let server;
  let browser;
  try {
    server = await serve(dist);
    base = `http://127.0.0.1:${server.address().port}`;
    const { chromium } = (await loadPlaywright()).default ?? (await loadPlaywright());
    browser = await chromium.launch({ channel: "chrome", headless: true, timeout: 25_000 });
  } catch (e) {
    failAll(`could not start browser: ${String(e.message).split("\n")[0]}`);
    server?.close();
    return;
  }

  const runOne = async (c) => {
    if (Date.now() - started > TOTAL_BUDGET_MS - 25_000) {
      results.set(c.id, { status: "failed", error: "skipped: out of time" });
      return;
    }
    let ctx;
    let timer;
    try {
      ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: "UTC", locale: "en-US", reducedMotion: "reduce", deviceScaleFactor: 1 });
      ctx.on("request", (req) => {
        requestCount++;
        const u = req.url();
        if (/^(https?|wss?|ftp):/.test(u) && new URL(u).origin !== base) badRequests.push(u);
      });
      ctx.on("response", (res) => {
        if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
      });
      ctx.on("console", (m) => {
        if (m.type() === "error") consoleErrors.push(m.text());
      });
      ctx.on("weberror", (e) => consoleErrors.push(`uncaught: ${e.error()?.message ?? e.error()}`));
      const page = await ctx.newPage();
      page.setDefaultTimeout(2500);
      await Promise.race([
        c.fn({ page }),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`check timed out after ${CHECK_TIMEOUT_MS / 1000}s`)), CHECK_TIMEOUT_MS);
        }),
      ]);
      results.set(c.id, { status: "passed", error: null });
    } catch (e) {
      results.set(c.id, { status: "failed", error: String(e?.message ?? e).split("\n")[0].slice(0, 400) });
    } finally {
      clearTimeout(timer);
      await Promise.race([ctx?.close().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    }
  };
  // Checks are independent (one browser context each): run 3 at a time.
  // The two checks that read what every other check recorded go last, alone.
  const tail = checks.filter((c) => c.tail);
  const queue = checks.filter((c) => !c.tail);
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) await runOne(c);
    }),
  );
  for (const c of tail) await runOne(c);

  if (SHOTS) {
    try {
      await Promise.race([takeShots(browser), new Promise((r) => setTimeout(r, 30_000))]);
    } catch (e) {
      console.error("screenshots failed:", e?.message ?? e);
    }
  }
  await Promise.race([browser.close().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  server.close();
}

try {
  await main();
} catch (e) {
  console.error("hidden run crashed:", e?.stack ?? e);
}
clearTimeout(watchdog);
writeResult();
process.exit(0);
