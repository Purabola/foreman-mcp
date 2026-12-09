#!/usr/bin/env node
// bench/report.mjs — read every run's metrics and grade output, write
// results.json, then render report.png from an HTML page with Playwright.
//
//   node bench/report.mjs [--root <dir>] [--out <dir>] [--task <name>] [--include-pilot]

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { buildResults } from "./lib/report/data.mjs";
import { renderReportHtml } from "./lib/report/render.mjs";
import { fmtMoney, fmtMinutes, fmtPercent, fmtRatio, fmtRatioRange } from "./lib/report/format.mjs";
import { getTask } from "./lib/tasks.mjs";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const VIEWPORT = { width: 1600, height: 1000 };

function usage() {
  return [
    "usage: node bench/report.mjs [--root <dir>] [--out <dir>] [--task shuttle|ballast] [--include-pilot]",
    "",
    "  --root <dir>     bench root with runs/, the task's schedule file, judge/ (shuttle)",
    "                   or judge-ballast/ (ballast); default: $BENCH_ROOT or ~/foreman-bench",
    "  --out <dir>      output directory, default: bench/results for shuttle,",
    "                   bench/results/ballast for ballast",
    "  --task <name>    which task's runs to report, default: shuttle",
    "  --include-pilot  also include pilot runs (and dry or smoke runs)",
  ].join("\n");
}

async function checkLayout(page) {
  return page.evaluate(() => {
    const issues = [];
    const describe = (el) => (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 48);
    const rectOf = (el) => el.getBoundingClientRect();

    for (const panel of document.querySelectorAll("[data-panel]")) {
      const box = rectOf(panel);
      for (const child of panel.querySelectorAll("*")) {
        const r = rectOf(child);
        if (r.width === 0 && r.height === 0) continue;
        if (
          r.left < box.left - 1 ||
          r.right > box.right + 1 ||
          r.top < box.top - 1 ||
          r.bottom > box.bottom + 1
        ) {
          issues.push(`panel ${panel.dataset.panel}: ${child.tagName} "${describe(child)}" sits outside the panel`);
        }
      }
    }

    // The svg root clips its own overflow, so text past the viewport is lost.
    for (const el of document.querySelectorAll("svg")) {
      const box = rectOf(el);
      for (const label of el.querySelectorAll("text")) {
        const r = rectOf(label);
        if (r.width === 0 && r.height === 0) continue;
        if (r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5) {
          issues.push(`svg label "${describe(label)}" is clipped by its chart`);
        }
      }
    }

    const doc = document.documentElement;
    if (doc.scrollWidth > 1600 || doc.scrollHeight > 1000) {
      issues.push(`page overflows the canvas: ${doc.scrollWidth}x${doc.scrollHeight}`);
    }
    return issues;
  });
}

async function renderPng(html, file) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    const consoleErrors = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    if (consoleErrors.length > 0) {
      throw new Error(`the report page logged errors:\n${consoleErrors.join("\n")}`);
    }
    const issues = await checkLayout(page);
    if (issues.length > 0) {
      throw new Error(`layout check failed:\n  ${issues.join("\n  ")}`);
    }

    await page.screenshot({ path: file, fullPage: false, animations: "disabled" });
  } finally {
    await browser.close();
  }
}

function summary(results) {
  const { ratios, arms } = results;
  const line = (name, ratio) =>
    `${name} ${fmtRatio(ratio.value)} ${fmtRatioRange(ratio.lo, ratio.hi)}`;
  const lines = [
    `runs: ${arms.F.n} foreman, ${arms.C.n} Claude Code`,
    `wall time median: ${fmtMinutes(arms.F.wallMs.median)} min vs ${fmtMinutes(arms.C.wallMs.median)} min`,
    `cost median: ${fmtMoney(arms.F.costUsd.median)} vs ${fmtMoney(arms.C.costUsd.median)}`,
    `hidden pass rate median: ${fmtPercent(arms.F.hiddenPassRate.median)} vs ${fmtPercent(arms.C.hiddenPassRate.median)}`,
    `ratios: ${line("time", ratios.time)} \u00b7 ${line("cost", ratios.cost)} \u00b7 ${line(
      "claude 5h",
      ratios.claudeLimit,
    )} \u00b7 ${line("hidden", ratios.hidden)}`,
  ];
  if (results.task === "ballast") {
    const review = (stats) =>
      `${stats.codeReview.wins}W/${stats.codeReview.losses}L/${stats.codeReview.ties}T`;
    lines.push(`fault score median: ${fmtPercent(arms.F.faultScore.median)} vs ${fmtPercent(arms.C.faultScore.median)}`);
    lines.push(`code review: F ${review(arms.F)} \u00b7 C ${review(arms.C)}`);
    lines.push(`own test count median: ${arms.F.ownTestCount.median ?? "n/a"} vs ${arms.C.ownTestCount.median ?? "n/a"}`);
  }
  return lines.join("\n");
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        root: { type: "string" },
        out: { type: "string" },
        task: { type: "string" },
        "include-pilot": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    });
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${usage()}\n`);
    process.exit(2);
  }
  const { values } = parsed;
  if (values.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const descriptor = getTask(values.task ?? "shuttle");
  const root = resolve(values.root ?? process.env.BENCH_ROOT ?? join(homedir(), "foreman-bench"));
  const defaultOut =
    descriptor.grade === "ballast" ? join(BENCH_DIR, "results", "ballast") : join(BENCH_DIR, "results");
  const out = resolve(values.out ?? defaultOut);
  const includePilot = values["include-pilot"] === true;

  const { results, warnings } = await buildResults({ root, benchDir: BENCH_DIR, includePilot, task: descriptor });
  for (const warning of warnings) process.stderr.write(`note: ${warning}\n`);
  if (results.runs.length === 0) {
    throw new Error(`no ${descriptor.name} runs with metrics.json under ${join(root, "runs")}`);
  }

  await mkdir(out, { recursive: true });
  await writeFile(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  const html = renderReportHtml(results);
  await writeFile(join(out, "report.html"), html);
  await renderPng(html, join(out, "report.png"));

  process.stdout.write(`${summary(results)}\n`);
  process.stdout.write(`wrote ${join(out, "results.json")}, report.html, report.png\n`);
}

main().catch((err) => {
  process.stderr.write(`report: ${err.message}\n`);
  process.exit(1);
});
