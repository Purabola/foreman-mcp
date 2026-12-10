// Builder-bench report: per task and model (mean over reps, plus each rep)
// and totals per model, from the runs' result.json and the judge files.
import fs from "node:fs";
import path from "node:path";
import { latestResults, readJson, round } from "./common.mjs";

// The numbers of one run that the report uses.
export function runRow(r) {
  const t = r.metrics?.total?.tokens || r.metrics?.tokens || {};
  const hidden = r.hidden || {};
  return {
    rep: r.rep,
    runId: r.runId,
    wallMin: num(r.wallMin),
    cost: num(r.metrics?.total?.cost ?? r.metrics?.cost),
    tokIn: (t.input || 0) + (t.cacheRead || 0),
    tokOut: (t.output || 0) + (t.reasoning || 0),
    outTokPerMin: num(r.metrics?.outTokPerMin),
    toolCalls: r.metrics?.toolCalls ?? 0,
    toolErrors: r.metrics?.toolErrors ?? 0,
    questions: r.questions?.count ?? 0,
    kills: r.watchdogKills?.count ?? 0,
    stray: r.strayFiles?.count ?? 0,
    // A run whose hidden checks could not run (no worktree, timeout) scores 0.
    hiddenPassRate: hidden.error && hidden.total == null ? 0 : num(hidden.passRate),
    testPass: r.testCmd?.cmd ? Boolean(r.testCmd.passed) : null,
    capHit: Boolean(r.capHit),
    state: r.state,
  };
}
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

export const MEAN_KEYS = ["wallMin", "cost", "tokIn", "tokOut", "outTokPerMin", "toolCalls", "toolErrors", "questions", "kills", "stray", "hiddenPassRate"];
export const SUM_KEYS = ["wallMin", "cost", "tokIn", "tokOut", "toolCalls", "toolErrors", "questions", "kills", "stray"];

export function mean(values) {
  const v = values.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

// W/T/L for the default pair only (<task>-r<i>.json); other pairs such as
// ember vs ember-max are listed apart, so they never mix into these counts.
const DEFAULT_JUDGE = /^(.+)-r(\d+)\.json$/;
function judgeCounts(root, task, model) {
  const out = { wins: 0, ties: 0, losses: 0, pairs: 0 };
  let names = [];
  try { names = fs.readdirSync(path.join(root, "judge")).filter((n) => { const m = n.match(DEFAULT_JUDGE); return m && m[1] === task; }); } catch { return out; }
  for (const n of names) {
    const j = readJson(path.join(root, "judge", n));
    if (!j || j.task !== task || !j.runs?.[model]) continue;
    out.pairs += 1;
    if (j.winner === model) out.wins += 1;
    else if (j.winner === "tie") out.ties += 1;
    else out.losses += 1;
  }
  return out;
}

// Judge files of non-default pairs: <task>-r<i>-<a>-vs-<b>.json.
function otherJudgePairs(root) {
  let names = [];
  try { names = fs.readdirSync(path.join(root, "judge")).filter((n) => n.endsWith(".json") && n.includes("-vs-")).sort(); } catch { return []; }
  const total = (s) => (s ? ["correctness", "edgeCases", "quality", "completeness"].reduce((a, d) => a + (s[d] || 0), 0) : null);
  return names.map((n) => readJson(path.join(root, "judge", n))).filter(Boolean).map((j) => ({
    task: j.task, rep: j.rep, models: j.models || Object.keys(j.runs || {}), winner: j.winner, agreed: j.agreed,
    scores: Object.fromEntries((j.models || Object.keys(j.runs || {})).map((m) => [m, total(j.scores?.[m])])),
  }));
}

function summarize(rows) {
  const s = { runs: rows.length };
  for (const k of MEAN_KEYS) s[k] = mean(rows.map((r) => r[k]));
  const withTests = rows.filter((r) => r.testPass != null);
  s.testPasses = withTests.filter((r) => r.testPass).length;
  s.testRuns = withTests.length;
  s.capHits = rows.filter((r) => r.capHit).length;
  return s;
}

export function buildReport(root) {
  const results = [...latestResults(root).values()];
  const tasks = {};
  for (const r of results) ((tasks[r.task] ||= {})[r.model] ||= []).push(runRow(r));
  const out = { root, generatedAt: new Date().toISOString(), tasks: {}, totals: {} };
  const perModel = {};
  for (const task of Object.keys(tasks).sort()) {
    out.tasks[task] = {};
    for (const model of Object.keys(tasks[task]).sort()) {
      const reps = tasks[task][model].sort((a, b) => a.rep - b.rep);
      out.tasks[task][model] = { mean: summarize(reps), judge: judgeCounts(root, task, model), reps };
      (perModel[model] ||= { rows: [], judge: { wins: 0, ties: 0, losses: 0, pairs: 0 } }).rows.push(...reps);
      for (const k of ["wins", "ties", "losses", "pairs"]) perModel[model].judge[k] += out.tasks[task][model].judge[k];
    }
  }
  out.otherPairs = otherJudgePairs(root);
  for (const model of Object.keys(perModel).sort()) {
    const { rows, judge } = perModel[model];
    const sums = Object.fromEntries(SUM_KEYS.map((k) => [k, rows.reduce((a, r) => a + (r[k] || 0), 0)]));
    const m = summarize(rows);
    out.totals[model] = {
      runs: rows.length, ...sums,
      meanWallMin: m.wallMin, meanCost: m.cost, outTokPerMin: m.outTokPerMin, hiddenPassRate: m.hiddenPassRate,
      testPasses: m.testPasses, testRuns: m.testRuns, capHits: m.capHits, judge,
    };
  }
  return out;
}

const fmt = (v, d = 2) => (v == null ? "-" : String(round(v, d)));
const pct = (v) => (v == null ? "-" : `${Math.round(v * 100)}%`);
const money = (v) => (v == null ? "-" : `$${v.toFixed(4)}`);
const cell = (meanV, reps, f) => (reps.length > 1 ? `${f(meanV)} (${reps.map(f).join(" / ")})` : f(meanV));

export function renderMarkdown(report) {
  const lines = ["# Builder bench report", "", `Root: ${report.root}  `, `Generated: ${report.generatedAt}`, "",
    "Cells show the mean over reps, then each rep in brackets. Tokens: in = input + cache read, out = output + reasoning.", "",
    "## Per task and model", "",
    "| task | model | runs | wall min | cost | tok in | tok out | out tok/min | tool calls | tool errors | questions | watchdog kills | stray files | hidden pass | own tests | judge W/T/L |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"];
  for (const [task, models] of Object.entries(report.tasks)) {
    for (const [model, { mean: m, judge, reps }] of Object.entries(models)) {
      const col = (k, f) => cell(m[k], reps.map((r) => r[k]), f);
      lines.push(`| ${task} | ${model} | ${m.runs}${m.capHits ? ` (${m.capHits} capped)` : ""} | ${col("wallMin", (v) => fmt(v, 1))} | ${col("cost", money)} | ${col("tokIn", (v) => fmt(v, 0))} | ${col("tokOut", (v) => fmt(v, 0))} | ${col("outTokPerMin", (v) => fmt(v, 0))} | ${col("toolCalls", (v) => fmt(v, 1))} | ${col("toolErrors", (v) => fmt(v, 1))} | ${col("questions", (v) => fmt(v, 1))} | ${col("kills", (v) => fmt(v, 1))} | ${col("stray", (v) => fmt(v, 1))} | ${col("hiddenPassRate", pct)} | ${m.testRuns ? `${m.testPasses}/${m.testRuns}` : "-"} | ${judge.pairs ? `${judge.wins}/${judge.ties}/${judge.losses}` : "-"} |`);
    }
  }
  lines.push("", "## Totals per model", "",
    "| model | runs | wall min (sum) | wall min (mean) | cost (sum) | tok in | tok out | out tok/min (mean) | tool calls | tool errors | questions | watchdog kills | stray files | hidden pass (mean) | own tests | judge W/T/L | capped |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [model, t] of Object.entries(report.totals)) {
    lines.push(`| ${model} | ${t.runs} | ${fmt(t.wallMin, 1)} | ${fmt(t.meanWallMin, 1)} | ${money(t.cost)} | ${fmt(t.tokIn, 0)} | ${fmt(t.tokOut, 0)} | ${fmt(t.outTokPerMin, 0)} | ${t.toolCalls} | ${t.toolErrors} | ${t.questions} | ${t.kills} | ${t.stray} | ${pct(t.hiddenPassRate)} | ${t.testRuns ? `${t.testPasses}/${t.testRuns}` : "-"} | ${t.judge.pairs ? `${t.judge.wins}/${t.judge.ties}/${t.judge.losses}` : "-"} | ${t.capHits} |`);
  }
  if (report.otherPairs?.length) {
    lines.push("", "## Other judged pairs", "", "Scores are the mean of both orders, summed over the four dimensions (out of 40).", "",
      "| task | rep | pair | winner | orders agreed | score A | score B |", "|---|---|---|---|---|---|---|");
    for (const p of report.otherPairs) {
      const [a, b] = p.models;
      lines.push(`| ${p.task} | ${p.rep} | ${a} vs ${b} | ${p.winner} | ${p.agreed ? "yes" : "no"} | ${fmt(p.scores[a], 1)} | ${fmt(p.scores[b], 1)} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}
