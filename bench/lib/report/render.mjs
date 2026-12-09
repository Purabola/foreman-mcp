// Builds the report.html page (and its inline SVG charts) from results.json.
// One fixed 1600x1000 canvas, 12-column grid, no external assets.

import { ARMS, FONT_STACK, GROUND, HAIRLINE, INK, PAGE, SECONDARY, TOKEN_PARTS, col } from "./theme.mjs";
import * as fmt from "./format.mjs";
import { getTask } from "../tasks.mjs";
import { BALLAST_GROUPS } from "./ballast.mjs";
import { numeric } from "./stats.mjs";
import { circle, esc, line, rect, scale, svg, text } from "./svg.mjs";

const LAYOUT = {
  masthead: { x: 40, y: 28, w: 1520, h: 24 },
  verdict: { x: 40, y: 64, w: 1520, h: 176 },
  row1: { y: 258, h: 276 },
  row2: { y: 550, h: 276 },
  notes: { x: 40, y: 842, w: 1520, h: 112 },
};

const PANEL_HEAD = 26; // title row + hairline; the svg fills the rest

const armRuns = (results, arm) => results.runs.filter((run) => run.arm === arm);

function niceMax(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
  for (const step of [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    const candidate = step * magnitude;
    if (candidate >= value - 1e-9) return candidate;
  }
  return magnitude * 10;
}

function panel({ name, title, note, box, body }) {
  const noteHtml = note ? `<span class="panel-note">${esc(note)}</span>` : "";
  return (
    `<section class="panel" data-panel="${name}" style="left:${box.x}px;top:${box.y}px;` +
    `width:${box.w}px;height:${box.h}px">` +
    `<div class="panel-head"><span class="panel-title">${esc(title)}</span>${noteHtml}</div>` +
    `<div class="panel-rule"></div>` +
    `<div class="panel-body">${body}</div>` +
    `</section>`
  );
}

function jitter(index, count, step) {
  return (index - (count - 1) / 2) * step;
}

// ------------------------------------------------------------------- verdict

function verdictBlock({ label, direction, ratio, absolute }) {
  const value = fmt.isNum(ratio?.value) ? fmt.fmtRatio(ratio.value) : "n/a";
  const range = fmt.isNum(ratio?.lo) ? fmt.fmtRatioRange(ratio.lo, ratio.hi) : "";
  const detail = absolute ?? "";
  return (
    `<div class="verdict-block" data-block="verdict-${label.toLowerCase().replace(/\W+/g, "-")}">` +
    `<div class="eyebrow">${esc(label)} \u00b7 ${esc(direction)}</div>` +
    `<div class="hero">${esc(value)}${range ? `<span class="hero-range">${esc(range)}</span>` : ""}</div>` +
    `<div class="verdict-abs">${esc(detail)}</div>` +
    `</div>`
  );
}

function verdict(results) {
  const { F, C } = results.arms;
  const both = (a, b, format) =>
    fmt.isNum(a) && fmt.isNum(b) ? `${format(a)} vs ${format(b)}` : "n/a";
  const blocks = [
    verdictBlock({
      label: "Time",
      direction: "lower is better",
      ratio: results.ratios.time,
      absolute: `median ${both(F.wallMs.median, C.wallMs.median, (v) => `${fmt.fmtMinutes(v)} min`)}`,
    }),
    verdictBlock({
      label: "Cost",
      direction: "lower is better",
      ratio: results.ratios.cost,
      absolute: `median ${both(F.costUsd.median, C.costUsd.median, (v) => fmt.fmtMoney(v))}`,
    }),
    verdictBlock({
      label: "Claude 5-hour limit used",
      direction: "lower is better",
      ratio: results.ratios.claudeLimit,
      absolute: `median ${both(F.claude5hDelta.median, C.claude5hDelta.median, (v) => `${fmt.fmtPoints(v)} pts`)}`,
    }),
    verdictBlock({
      label: "Hidden tests",
      direction: "higher is better",
      ratio: results.ratios.hidden,
      absolute: `median ${both(F.hiddenPassRate.median, C.hiddenPassRate.median, (v) => fmt.fmtPercent(v, 0))}`,
    }),
  ];
  const width = (LAYOUT.verdict.w - 3 * 20) / 4;
  const blocksHtml = blocks
    .map(
      (block, i) =>
        `<div class="verdict-slot" style="left:${i * (width + 20)}px;width:${width}px">${block}</div>`,
    )
    .join("");
  return (
    `<div class="verdict" data-block="verdict" style="left:${LAYOUT.verdict.x}px;` +
    `top:${LAYOUT.verdict.y}px;width:${LAYOUT.verdict.w}px;height:${LAYOUT.verdict.h}px">` +
    blocksHtml +
    `</div>`
  );
}

// ----------------------------------------------------------------- wall time

function wallPanel(results, box, { capMin }) {
  const height = box.h - PANEL_HEAD;
  const labelWidth = 92;
  const plotLeft = labelWidth;
  const plotRight = box.w - 12;
  const rows = [
    { arm: "F", y: 76 },
    { arm: "C", y: 152 },
  ];
  const longest = Math.max(
    0,
    ...rows.map((row) => results.arms[row.arm].wallMs.max ?? 0),
    ...results.runs.map((run) => run.wall?.ms ?? 0),
  );
  // The task's cap sits just inside the right edge, so cap + 1 min is the floor
  // of the axis; longer runs widen it.
  const domainMinutes = Math.max(capMin + 1, Math.ceil(longest / 60000));
  const px = scale(0, domainMinutes, plotLeft, plotRight);
  const step = [10, 15, 20, 30, 60].find((candidate) => domainMinutes / candidate <= 5) ?? 120;
  const ticks = [];
  for (let tick = 0; tick <= domainMinutes + 1e-9; tick += step) ticks.push(tick);
  const parts = [];

  for (const tick of ticks) {
    parts.push(line(px(tick), 44, px(tick), 190, { stroke: HAIRLINE, width: 1, opacity: 0.55 }));
  }
  parts.push(line(plotLeft - 8, 190, plotRight + 4, 190, { stroke: HAIRLINE }));
  for (const tick of ticks) {
    parts.push(line(px(tick), 190, px(tick), 195, { stroke: HAIRLINE }));
    parts.push(
      text(px(tick), 207, String(tick), { size: 9.5, fill: SECONDARY, anchor: "middle" }),
    );
  }

  const capX = px(capMin);
  parts.push(line(capX, 38, capX, 186, { stroke: INK, width: 1, opacity: 0.45, dash: "3 3" }));
  parts.push(text(capX - 4, 34, `${capMin} min cap`, { size: 9.5, fill: SECONDARY, anchor: "end" }));

  for (const row of rows) {
    const style = ARMS[row.arm];
    const runs = armRuns(results, row.arm);
    const times = runs.map((run) => run.wall?.ms).filter((v) => fmt.isNum(v));
    const stats = results.arms[row.arm].wallMs;
    parts.push(text(0, row.y - 5, style.name, { size: 13, weight: 600 }));
    parts.push(
      text(0, row.y + 12, `median ${fmt.fmtMinutes(stats.median)} min`, {
        size: 10.5,
        fill: SECONDARY,
      }),
    );
    runs.forEach((run, index) => {
      const ms = run.wall?.ms;
      if (!fmt.isNum(ms)) return;
      const cx = px(ms / 60000);
      const cy = row.y + jitter(index, runs.length, 6.5);
      const hollow = run.wall?.capHit === true;
      parts.push(
        circle(cx, cy, 4.5, {
          fill: hollow ? GROUND : style.base,
          stroke: hollow ? style.base : GROUND,
          strokeWidth: hollow ? 2 : 1.5,
        }),
      );
    });
    if (times.length === 0) {
      parts.push(text(plotLeft + 4, row.y + 4, "no runs", { size: 10.5, fill: SECONDARY }));
    }
    if (fmt.isNum(stats.median)) {
      // A short tick, not a bar from 0: the median position, the dots carry the runs.
      const tickX = px(stats.median / 60000);
      parts.push(rect(tickX - 1.5, row.y - 12, 3, 24, { fill: style.shades[0] }));
    }
  }

  return panel({
    name: "wall",
    title: "Wall time",
    note: "one dot per run, axis in minutes \u00b7 tick = median \u00b7 hollow = hit the cap",
    box,
    body: svg(box.w, height, parts.join(""), { title: "Wall time per run and arm" }),
  });
}

// -------------------------------------------------------------------- tokens

function tokenTotals(tokens) {
  return TOKEN_PARTS.reduce((sum, part) => sum + (tokens?.[part.key] ?? 0), 0);
}

function tokensPanel(results, box) {
  const height = box.h - PANEL_HEAD;
  const labelRight = 148;
  const plotLeft = 152;
  const maxBarWidth = 610;
  const bars = [
    { arm: "F", part: "orchestrator", label: "Opus lead", y: 54 },
    { arm: "F", part: "builders", label: "DeepSeek builders", y: 84 },
    { arm: "C", part: "orchestrator", label: "Opus lead", y: 152 },
    { arm: "C", part: "builders", label: "Opus subagents", y: 182 },
  ];
  const totals = bars.map((bar) => tokenTotals(results.arms[bar.arm].tokens[bar.part]));
  const maxTotal = Math.max(1, ...totals);
  const px = (value) => plotLeft + (value / maxTotal) * maxBarWidth;
  const parts = [];
  const barHeight = 22;

  parts.push(text(0, 40, "foreman", { size: 12, weight: 600, fill: ARMS.F.base }));
  parts.push(text(0, 138, "Claude Code", { size: 12, weight: 600, fill: ARMS.C.base }));

  bars.forEach((bar, index) => {
    const style = ARMS[bar.arm];
    const tokens = results.arms[bar.arm].tokens[bar.part];
    const total = totals[index];
    parts.push(
      text(labelRight, bar.y + 15, bar.label, {
        size: 11,
        fill: SECONDARY,
        anchor: "end",
      }),
    );
    let cursor = plotLeft;
    const barEnd = px(total);
    if (total > 0) {
      TOKEN_PARTS.forEach((part, partIndex) => {
        const value = tokens?.[part.key] ?? 0;
        const width = (value / total) * (barEnd - plotLeft);
        parts.push(
          rect(cursor, bar.y, width, barHeight, { fill: style.shades[partIndex] }),
        );
        if (width >= 46) {
          parts.push(
            text(cursor + width / 2, bar.y + 15, part.label, {
              size: 9.5,
              fill: partIndex < 2 ? style.onDark : style.onLight,
              anchor: "middle",
            }),
          );
        }
        cursor += width;
      });
      parts.push(
        text(barEnd + 7, bar.y + 15, fmt.fmtTokens(total), { size: 11, weight: 600 }),
      );
    } else {
      parts.push(text(plotLeft + 2, bar.y + 15, "n/a", { size: 10.5, fill: SECONDARY }));
    }
  });

  // Key: same four token types, one swatch per arm hue, dark to light.
  const keyY = 222;
  parts.push(text(0, keyY, "token type", { size: 10, fill: SECONDARY }));
  const keyWidth = 158;
  TOKEN_PARTS.forEach((part, index) => {
    const x = plotLeft + index * keyWidth;
    const shade = ARMS.F.shades[index];
    const shadeC = ARMS.C.shades[index];
    parts.push(rect(x, keyY - 9, 9, 4.5, { fill: shade }));
    parts.push(rect(x, keyY - 4, 9, 4.5, { fill: shadeC }));
    parts.push(text(x + 14, keyY, part.label, { size: 10.5, fill: INK }));
  });
  parts.push(
    text(plotLeft, 240, "swatches: foreman (top) and Claude Code (bottom), dark to light", {
      size: 9.5,
      fill: SECONDARY,
    }),
  );

  return panel({
    name: "tokens",
    title: "Tokens",
    note: "median per arm, orchestrator + builders",
    box,
    body: svg(box.w, height, parts.join(""), { title: "Tokens per arm, split by type" }),
  });
}

// ---------------------------------------------------------------------- cost

function costPanel(results, box) {
  const height = box.h - PANEL_HEAD;
  const axisLeft = 38;
  const axisRight = box.w - 10 - 46; // room for the Claude Code median label
  const top = 26;
  const bottom = 206;
  const runList = [...armRuns(results, "F"), ...armRuns(results, "C")];
  const costs = runList.map((run) => run.totals?.costUsd).filter((v) => fmt.isNum(v));
  const topValue = niceMax(Math.max(1, ...costs));
  const py = scale(0, topValue, bottom, top);
  const parts = [];

  const tickStep = (() => {
    for (const step of [1, 2, 2.5, 5, 10, 20, 25, 50, 100]) {
      if (topValue / step <= 6) return step;
    }
    return topValue;
  })();
  for (let tick = 0; tick <= topValue + 1e-9; tick += tickStep) {
    parts.push(line(axisLeft, py(tick), box.w - 10, py(tick), { stroke: HAIRLINE, opacity: 0.6 }));
    parts.push(
      text(axisLeft - 8, py(tick) + 3.5, fmt.fmtMoney(tick, tick % 1 === 0 ? 0 : 1), {
        size: 9.5,
        fill: SECONDARY,
        anchor: "end",
      }),
    );
  }

  const columnWidth = 24;
  const columnGap = 5;
  const groupGap = 34;
  const groupWidth = 5 * columnWidth + 4 * columnGap;
  const totalWidth = groupWidth * 2 + groupGap;
  const start = axisLeft + ((box.w - 10 - axisLeft) - totalWidth) / 2;
  const groups = [
    { arm: "F", x: start },
    { arm: "C", x: start + groupWidth + groupGap },
  ];

  for (const group of groups) {
    const style = ARMS[group.arm];
    const runs = armRuns(results, group.arm);
    const groupOffset = ((5 - runs.length) * (columnWidth + columnGap)) / 2;
    runs.forEach((run, index) => {
      const orchestration = run.opus?.costUsd;
      const builders = run.builders?.costUsd;
      const total = run.totals?.costUsd;
      if (!fmt.isNum(total)) return;
      const x = group.x + groupOffset + index * (columnWidth + columnGap);
      const buildersValue = fmt.isNum(builders) ? builders : 0;
      const orchestrationValue = fmt.isNum(orchestration) ? orchestration : Math.max(0, total - buildersValue);
      const builderTop = py(total);
      const splitY = py(orchestrationValue);
      parts.push(
        rect(x, splitY, columnWidth, bottom - splitY, { fill: style.base }),
      );
      parts.push(
        rect(x, builderTop, columnWidth, splitY - builderTop - 1.5, { fill: style.mid }),
      );
    });

    const stats = results.arms[group.arm].costUsd;
    if (fmt.isNum(stats.median)) {
      const y = py(stats.median);
      parts.push(
        line(group.x - 5, y, group.x + groupWidth + 5, y, { stroke: INK, width: 1, opacity: 0.45 }),
      );
      const labelOnRight = group.arm === "C";
      parts.push(
        text(labelOnRight ? group.x + groupWidth + 9 : group.x - 9, y + 3.5, fmt.fmtMoney(stats.median), {
          size: 10.5,
          weight: 600,
          anchor: labelOnRight ? "start" : "end",
        }),
      );
    }
    parts.push(
      line(group.x, bottom + 1, group.x + groupWidth, bottom + 1, { stroke: HAIRLINE }),
    );
    parts.push(
      text(group.x + groupWidth / 2, bottom + 16, style.name, {
        size: 11,
        fill: style.base,
        anchor: "middle",
        weight: 600,
      }),
    );
  }

  parts.push(
    text(axisLeft - 8, top - 12, "USD", { size: 9.5, fill: SECONDARY, anchor: "end" }),
  );
  parts.push(
    text(axisLeft, bottom + 32, "one column per run, darker part = orchestrator, lighter = builders", {
      size: 9.5,
      fill: SECONDARY,
    }),
  );

  return panel({
    name: "cost",
    title: "Cost",
    note: "API-equivalent USD per run",
    box,
    body: svg(box.w, height, parts.join(""), { title: "API-equivalent cost per run" }),
  });
}

// ----------------------------------------------------------------- small axes

/** Two-arm dot row plot: dots, min-max hairline and a median bar. The median
 *  number sits in the label column so it never collides with the dots. */
function armRows(parts, { values, px, rows, zero = 0, axisLeft, formatMedian, radius = 3.6, jitterStep = 3.2 }) {
  for (const row of rows) {
    const style = ARMS[row.arm];
    const armValues = numeric(values[row.arm] ?? []);
    parts.push(text(0, row.y + 3.5, row.arm, { size: 10, weight: 600, fill: style.base }));
    parts.push(
      text(axisLeft - 7, row.y + 3.5, formatMedian(row.stats.median), {
        size: 9.5,
        fill: SECONDARY,
        anchor: "end",
      }),
    );
    if (fmt.isNum(row.stats.min) && fmt.isNum(row.stats.max) && row.stats.max !== row.stats.min) {
      parts.push(
        line(px(row.stats.min), row.y, px(row.stats.max), row.y, {
          stroke: style.base,
          opacity: 0.35,
        }),
      );
    }
    if (fmt.isNum(row.stats.median)) {
      parts.push(rect(zero, row.y - 2.5, px(row.stats.median) - zero, 5, { fill: style.base, opacity: 0.55 }));
    }
    armValues.forEach((value, index) => {
      const cy = row.y + jitter(index, armValues.length, jitterStep);
      parts.push(circle(px(value), cy, radius, { fill: style.base, stroke: GROUND, strokeWidth: 1 }));
    });
  }
  return parts;
}

const LIMIT_CELLS = [
  { title: "Claude 5-hour \u00b7 % used", stat: "claude5hDelta", x: 0, y: 0, pick: (run) => run.limits?.claude?.fiveHour?.delta },
  { title: "Claude weekly \u00b7 % used", stat: "claude7dDelta", x: 248, y: 0, pick: (run) => run.limits?.claude?.sevenDay?.delta },
  { title: "Go rolling \u00b7 % used", stat: "goRollingDelta", x: 0, y: 122, pick: (run) => run.limits?.go?.rolling?.delta },
  { title: "Go weekly \u00b7 % used", stat: "goWeeklyDelta", x: 248, y: 122, pick: (run) => run.limits?.go?.weekly?.delta },
];

function limitsPanel(results, box) {
  const height = box.h - PANEL_HEAD;
  const parts = [];

  for (const cell of LIMIT_CELLS) {
    const left = cell.x;
    const axisLeft = left + 52;
    const axisRight = left + 238;
    const fStats = results.arms.F[cell.stat];
    const cStats = results.arms.C[cell.stat];
    const maximum = Math.max(
      1,
      fmt.isNum(fStats.max) ? fStats.max : 0,
      fmt.isNum(cStats.max) ? cStats.max : 0,
    );
    const topValue = niceMax(maximum);
    const px = scale(0, topValue, axisLeft, axisRight);
    parts.push(text(left, cell.y + 10, cell.title, { size: 10.5, fill: SECONDARY }));
    parts.push(line(axisLeft, cell.y + 72, axisRight, cell.y + 72, { stroke: HAIRLINE }));
    parts.push(text(axisLeft, cell.y + 84, "0", { size: 9, fill: SECONDARY }));
    parts.push(
      text(axisRight, cell.y + 84, `${fmt.fmtPoints(topValue)}%`, {
        size: 9,
        fill: SECONDARY,
        anchor: "end",
      }),
    );
    const values = {
      F: armRuns(results, "F").map(cell.pick),
      C: armRuns(results, "C").map(cell.pick),
    };
    armRows(parts, {
      values,
      px,
      zero: axisLeft,
      axisLeft,
      formatMedian: (value) => (fmt.isNum(value) ? fmt.fmtPoints(value) : "n/a"),
      rows: [
        { arm: "F", y: cell.y + 36, stats: fStats },
        { arm: "C", y: cell.y + 60, stats: cStats },
      ],
    });
  }

  return panel({
    name: "limits",
    title: "Limits",
    note: "points used per run \u00b7 approximate (whole percents)",
    box,
    body: svg(box.w, height, parts.join(""), { title: "Subscription limits used per arm" }),
  });
}

const QUALITY_ROWS = [
  {
    key: "hiddenPassRate",
    title: "hidden tests \u00b7 %",
    axisMax: 100,
    format: (v) => fmt.fmtPercent(v, 0),
    pick: (run) => run.hiddenPassRate,
  },
  {
    key: "judgeOverall",
    title: "judge overall \u00b7 1-10",
    axisMax: 10,
    format: (v) => String(Math.round(v * 10) / 10),
    pick: (run) => run.judge?.overall,
  },
  {
    key: "playtestFeel",
    title: "your playtest feel \u00b7 1-10",
    axisMax: 10,
    format: (v) => String(Math.round(v * 10) / 10),
    pick: (run) => run.playtest?.feel,
  },
];

function qualityPanel(results, box) {
  const height = box.h - PANEL_HEAD;
  const parts = [];
  const axisLeft = 58;
  const axisRight = box.w - 12;

  QUALITY_ROWS.forEach((row, index) => {
    const y = index * 80;
    const fStats = results.arms.F[row.key];
    const cStats = results.arms.C[row.key];
    const topValue = Math.max(row.axisMax, Math.ceil(fStats.max ?? 0), Math.ceil(cStats.max ?? 0));
    const px = scale(0, topValue, axisLeft, axisRight);
    parts.push(text(0, y + 11, row.title, { size: 10.5, fill: SECONDARY }));
    parts.push(line(axisLeft, y + 66, axisRight, y + 66, { stroke: HAIRLINE }));
    parts.push(text(axisLeft, y + 78, row.format(0), { size: 9, fill: SECONDARY }));
    parts.push(
      text(axisRight, y + 78, row.format(topValue), { size: 9, fill: SECONDARY, anchor: "end" }),
    );
    const values = {
      F: armRuns(results, "F").map(row.pick),
      C: armRuns(results, "C").map(row.pick),
    };
    armRows(parts, {
      values,
      px,
      zero: axisLeft,
      axisLeft,
      formatMedian: (value) => (fmt.isNum(value) ? row.format(value) : "n/a"),
      rows: [
        { arm: "F", y: y + 34, stats: fStats },
        { arm: "C", y: y + 56, stats: cStats },
      ],
    });
  });

  return panel({
    name: "quality",
    title: "Quality",
    note: "hidden tests, blind judge, your playtest",
    box,
    body: svg(box.w, height, parts.join(""), { title: "Quality per arm" }),
  });
}

// ------------------------------------------------------------ ballast quality

/** A 0-100 dot row section: title, two arm rows, a hairline axis and 0/100
 *  labels. Shared by the hidden pass rate and the fault score. */
function percentSection(parts, { title, y, axisLeft, axisRight, armValues, armStats }) {
  const px = scale(0, 100, axisLeft, axisRight);
  parts.push(text(0, y, title, { size: 10.5, fill: SECONDARY }));
  parts.push(line(axisLeft, y + 50, axisRight, y + 50, { stroke: HAIRLINE }));
  parts.push(text(axisLeft, y + 60, "0", { size: 9, fill: SECONDARY }));
  parts.push(text(axisRight, y + 60, "100%", { size: 9, fill: SECONDARY, anchor: "end" }));
  armRows(parts, {
    values: armValues,
    px,
    zero: axisLeft,
    axisLeft,
    formatMedian: (value) => (fmt.isNum(value) ? fmt.fmtPercent(value, 0) : "n/a"),
    rows: [
      { arm: "F", y: y + 20, stats: armStats.F },
      { arm: "C", y: y + 38, stats: armStats.C },
    ],
  });
  return parts;
}

// The groups in two blocks so the table stays short: four on the left, three
// on the right. Column x positions are the right edge of each cell (the numbers
// are right-aligned); the better arm's cell gets a faint tint of its own hue.
const GROUP_BLOCKS = [4, 3];
const GROUP_BLOCK_X = [0, 256];
const GROUP_CELL_END = [
  [170, 232],
  [426, 488],
];

function groupTable(parts, results, top) {
  let cursor = 0;
  GROUP_BLOCKS.forEach((count, block) => {
    const names = BALLAST_GROUPS.slice(cursor, cursor + count);
    cursor += count;
    const x = GROUP_BLOCK_X[block];
    const [fEnd, cEnd] = GROUP_CELL_END[block];
    parts.push(text(x, top, "group", { size: 9, fill: SECONDARY }));
    parts.push(text(fEnd, top, "F", { size: 9, weight: 600, fill: ARMS.F.base, anchor: "end" }));
    parts.push(text(cEnd, top, "C", { size: 9, weight: 600, fill: ARMS.C.base, anchor: "end" }));
    names.forEach((name, index) => {
      const y = top + 12 + index * 12;
      parts.push(text(x, y, name, { size: 9.5, fill: SECONDARY }));
      const f = results.arms.F.groups?.[name]?.median;
      const c = results.arms.C.groups?.[name]?.median;
      const better = fmt.isNum(f) && fmt.isNum(c) ? (f > c ? "F" : c > f ? "C" : null) : null;
      const cell = (value, arm, end) => {
        const strong = better === arm;
        if (strong) {
          // A short underline and bolder ink: the better cell of the row, no
          // block of colour that would run into the next row.
          parts.push(line(end - 15, y + 3.5, end + 1, y + 3.5, { stroke: ARMS[arm].base, width: 1.5, opacity: 0.7 }));
        }
        parts.push(
          text(end, y, fmt.fmtPercent(value, 0), {
            size: 9.5,
            weight: strong ? 600 : 400,
            fill: strong ? INK : SECONDARY,
            anchor: "end",
          }),
        );
      };
      cell(f, "F", fEnd);
      cell(c, "C", cEnd);
    });
  });
}

function qualityPanelBallast(results, box) {
  const height = box.h - PANEL_HEAD;
  const parts = [];
  const axisLeft = 58;
  const axisRight = box.w - 12;
  const armValues = (pick) => ({
    F: armRuns(results, "F").map(pick),
    C: armRuns(results, "C").map(pick),
  });

  percentSection(parts, {
    title: "hidden tests \u00b7 %",
    y: 12,
    axisLeft,
    axisRight,
    armValues: armValues((run) => run.hiddenPassRate),
    armStats: { F: results.arms.F.hiddenPassRate, C: results.arms.C.hiddenPassRate },
  });
  percentSection(parts, {
    title: "fault handling \u00b7 %",
    y: 94,
    axisLeft,
    axisRight,
    armValues: armValues((run) => run.faultScore),
    armStats: { F: results.arms.F.faultScore, C: results.arms.C.faultScore },
  });
  groupTable(parts, results, 164);

  const { F, C } = results.arms;
  const review = (stats) => `${stats.codeReview.wins} win / ${stats.codeReview.losses} lost / ${stats.codeReview.ties} tie`;
  parts.push(
    text(0, 230, `code review \u00b7 F ${review(F)} \u00b7 C ${review(C)}`, {
      size: 9.5,
      fill: SECONDARY,
    }),
  );
  parts.push(
    text(
      0,
      242,
      `a pair's verdict counts only when both judge rounds agree \u00b7 own tests (median) F ${fmt.fmtInt(
        F.ownTestCount.median,
      )} / C ${fmt.fmtInt(C.ownTestCount.median)}`,
      { size: 9.5, fill: SECONDARY },
    ),
  );

  return panel({
    name: "quality",
    title: "Quality",
    note: "hidden suite, fault score, code review",
    box,
    body: svg(box.w, height, parts.join(""), { title: "Quality per arm" }),
  });
}

// ------------------------------------------------------------------- notes

function flaggedText(results) {
  if (results.flags.length === 0) return "No flagged runs.";
  return results.flags
    .map((entry) => `${entry.runId} (${entry.flags.join(", ")})`)
    .join("; ");
}

function fmtRatePerMtok(value) {
  if (!fmt.isNum(value)) return "n/a";
  if (value === 0) return "$0";
  const digits = value < 0.01 ? 3 : value < 1 ? 2 : value % 1 === 0 ? 0 : 2;
  return `$${value.toFixed(digits)}`;
}

/**
 * Footnote prices. bench/prices.json is { date, sources: [url], models:
 * { "<model id>": { input, output, cacheRead, cacheWrite } } } in USD per Mtok.
 */
function priceLines(results) {
  const table = results.prices?.table;
  const models = table && typeof table === "object" ? table.models : null;
  if (!models || typeof models !== "object" || Object.keys(models).length === 0) {
    return [
      `Prices: ${results.prices?.source ?? "n/a"}, ${results.prices?.date ?? "n/a"}. ` +
        "API-equivalent USD: Opus rates for Claude tokens, DeepSeek rates for builder tokens.",
    ];
  }
  const hosts = [];
  for (const url of Array.isArray(table.sources) ? table.sources : []) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, "");
      if (!hosts.includes(host)) hosts.push(host);
    } catch {
      // A malformed source URL must not break the report; it simply is not named.
    }
  }
  const heading =
    `USD per Mtok, dated ${table.date ?? results.prices?.date ?? "n/a"}` +
    `${hosts.length > 0 ? `, from ${hosts.join(", ")}` : ""}:`;
  const rates = Object.entries(models).map(
    ([id, value]) =>
      `${id} \u00b7 ${fmtRatePerMtok(value?.input)} in \u00b7 ${fmtRatePerMtok(value?.output)} out ` +
      `\u00b7 ${fmtRatePerMtok(value?.cacheRead)} cache read \u00b7 ${fmtRatePerMtok(value?.cacheWrite)} cache write`,
  );
  return [heading, ...rates, "Claude tokens priced at Opus rates, builder tokens at DeepSeek rates."];
}

function notes(results, descriptor) {
  const { F, C } = results.arms;
  const pairs = new Set(results.runs.map((run) => run.pairId).filter(Boolean));
  const generated = results.generatedAt.replace("T", " ").slice(0, 16) + " UTC";
  const priceSource = results.prices?.source ?? "n/a";
  const priceDate = results.prices?.date ?? "n/a";
  // The Shuttle page keeps exactly the footnote it always had; the Ballast
  // one names its cap and what replaces the playtest.
  const reading = [
    ...(descriptor.playtest
      ? []
      : [
          `Runs are capped at ${descriptor.capMin} min; a run at the cap is flagged cap-hit.`,
          `Quality: the hidden suite per group, the fault score and a two-round code review. No playtest for ${descriptor.label}.`,
        ]),
    "Limit numbers are approximate: both services report whole percents.",
    "Ratio ranges: bootstrap 95%, 2000 resamples of the medians.",
    `Generated ${generated}.`,
  ];
  const columns = [
    {
      box: col(1, 4),
      title: "Runs",
      lines: [
        `${F.n} foreman and ${C.n} Claude Code runs${pairs.size ? `, ${pairs.size} pairs` : ""}.`,
        `Flagged: ${flaggedText(results)}`,
      ],
    },
    {
      box: col(5, 5),
      title: "Prices",
      lines: priceLines(results),
    },
    {
      box: col(10, 3),
      title: "Reading",
      lines: reading,
    },
  ];
  const html = columns
    .map(
      (column) =>
        `<div class="note-col" data-block="note" style="left:${column.box.x - LAYOUT.notes.x}px;` +
        `top:14px;width:${column.box.w}px">` +
        `<div class="note-title">${esc(column.title)}</div>` +
        column.lines.map((lineText) => `<div class="note-line">${esc(lineText)}</div>`).join("") +
        `</div>`,
    )
    .join("");
  return (
    `<div class="notes" data-block="notes" style="left:${LAYOUT.notes.x}px;top:${LAYOUT.notes.y}px;` +
    `width:${LAYOUT.notes.w}px;height:${LAYOUT.notes.h}px">${html}</div>`
  );
}

// -------------------------------------------------------------------- page

export function renderReportHtml(results) {
  const descriptor = getTask(results.task ?? "shuttle");
  const wall = { ...col(1, 5), y: LAYOUT.row1.y, h: LAYOUT.row1.h };
  const tokens = { ...col(6, 7), y: LAYOUT.row1.y, h: LAYOUT.row1.h };
  const cost = { ...col(1, 4), y: LAYOUT.row2.y, h: LAYOUT.row2.h };
  const limits = { ...col(5, 4), y: LAYOUT.row2.y, h: LAYOUT.row2.h };
  const quality = { ...col(9, 4), y: LAYOUT.row2.y, h: LAYOUT.row2.h };

  const generated = results.generatedAt.replace("T", " ").slice(0, 16) + " UTC";
  const nPerArm = `${results.arms.F.n} foreman / ${results.arms.C.n} Claude Code runs`;
  const subject =
    descriptor.name === "ballast"
      ? "one charge-hold daemon build (Ballast), same task, no human at the keyboard"
      : "one badminton build (Shuttle), same task, no human at the keyboard";

  const body = [
    `<header class="masthead" data-block="masthead" style="left:${LAYOUT.masthead.x}px;top:${LAYOUT.masthead.y}px;width:${LAYOUT.masthead.w}px;height:${LAYOUT.masthead.h}px">` +
      `<span class="masthead-title">foreman vs Claude Code \u00b7 ${esc(subject)}</span>` +
      `<span class="masthead-meta">ratios are foreman \u00f7 Claude Code \u00b7 ${esc(nPerArm)} \u00b7 ${esc(generated)}</span>` +
      `</header>`,
    `<div class="rule" style="left:${LAYOUT.verdict.x}px;top:${LAYOUT.verdict.y}px;width:${LAYOUT.verdict.w}px"></div>`,
    verdict(results),
    `<div class="rule" style="left:${LAYOUT.verdict.x}px;top:${LAYOUT.verdict.y + LAYOUT.verdict.h}px;width:${LAYOUT.verdict.w}px"></div>`,
    wallPanel(results, wall, { capMin: descriptor.capMin }),
    tokensPanel(results, tokens),
    costPanel(results, cost),
    limitsPanel(results, limits),
    descriptor.grade === "ballast" ? qualityPanelBallast(results, quality) : qualityPanel(results, quality),
    `<div class="rule" style="left:${LAYOUT.notes.x}px;top:${LAYOUT.notes.y}px;width:${LAYOUT.notes.w}px"></div>`,
    notes(results, descriptor),
  ].join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>foreman vs Claude Code \u2014 benchmark report</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: ${PAGE.width}px; height: ${PAGE.height}px; overflow: hidden; }
  body {
    position: relative;
    background: ${GROUND};
    color: ${INK};
    font-family: ${FONT_STACK};
    font-variant-numeric: tabular-nums;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }
  .masthead { position: absolute; display: flex; justify-content: space-between; align-items: baseline; }
  .masthead-title { font-size: 14px; font-weight: 600; letter-spacing: -0.005em; }
  .masthead-meta { font-size: 11px; color: ${SECONDARY}; }
  .rule { position: absolute; height: 1px; background: ${HAIRLINE}; }
  .verdict { position: absolute; }
  .verdict-slot { position: absolute; top: 20px; }
  .eyebrow { font-size: 10.5px; letter-spacing: 0.11em; text-transform: uppercase; color: ${SECONDARY}; font-weight: 600; }
  .hero { font-size: 54px; line-height: 1.02; font-weight: 600; letter-spacing: -0.03em; margin-top: 6px; }
  .hero-range { font-size: 17px; font-weight: 400; letter-spacing: 0; color: ${SECONDARY}; margin-left: 8px; }
  .verdict-abs { font-size: 11.5px; color: ${SECONDARY}; margin-top: 8px; }
  .panel { position: absolute; display: flex; flex-direction: column; }
  .panel-head { display: flex; justify-content: space-between; align-items: baseline; height: 18px; }
  .panel-title { font-size: 11.5px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; }
  .panel-note { font-size: 10px; color: ${SECONDARY}; }
  .panel-rule { height: 1px; background: ${HAIRLINE}; margin-top: 7px; }
  .panel-body { flex: 1; min-height: 0; }
  .panel-body svg { display: block; }
  .notes { position: absolute; }
  .note-col { position: absolute; }
  .note-title { font-size: 9.5px; font-weight: 600; letter-spacing: 0.11em; text-transform: uppercase; color: ${SECONDARY}; margin-bottom: 4px; }
  .note-line { font-size: 10.5px; line-height: 1.42; color: ${SECONDARY}; }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}
