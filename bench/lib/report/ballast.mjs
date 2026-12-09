// Ballast-only grading data: the hidden suite's groups and the code-review
// verdict rule. Shuttle is graded by screenshots, a judge and a playtest
// (data.mjs handles those); Ballast is graded by the hidden suite per group and
// by a two-round blind code review.

import { normalizePassRate } from "./stats.mjs";

// The hidden suite's groups, in the order the report's table shows them
// (docs/benchmark-ballast.md).
export const BALLAST_GROUPS = ["protocol", "policy", "schedule", "persistence", "faults", "cli", "lifecycle"];

function isRec(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNum(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * grade.json hidden.groups -> { group: percent 0-100 }. A group the grade file
 * does not carry is left out; the report shows it as n/a.
 */
export function groupPercents(groups) {
  if (!isRec(groups)) return null;
  const out = {};
  for (const name of BALLAST_GROUPS) {
    // grade.json stores passRate as a fraction; normalizePassRate accepts
    // whole percents too and normalises both to 0-100.
    const percent = normalizePassRate(groups[name]?.passRate);
    if (percent !== null) out[name] = percent;
  }
  return out;
}

/**
 * One run's code review, from <root>/judge-ballast/<pairId>.json (format:
 * rounds with swapped A/B labels, a preferred label per round, and the verdict
 * the judge task decided). The verdict is a run id only when both rounds agree,
 * otherwise "tie"; this reads the file's own verdict and `agree` so the rule is
 * applied in one place, the judge.
 *
 * Returns { result: "won" | "lost" | "tie", score } where score is the run's
 * average `overall` across the two rounds (null when no round scored it).
 */
export function codeReview(judgeFile, runId) {
  if (!isRec(judgeFile)) return null;
  const overalls = [];
  for (const round of Array.isArray(judgeFile.rounds) ? judgeFile.rounds : []) {
    if (!isRec(round) || !isRec(round.labels) || !isRec(round.scores)) continue;
    for (const label of Object.keys(round.labels)) {
      if (round.labels[label] !== runId) continue;
      const overall = round.scores[label]?.overall;
      if (isNum(overall)) overalls.push(overall);
    }
  }
  const verdict = typeof judgeFile.verdict === "string" ? judgeFile.verdict : null;
  let result = null;
  if (verdict === "tie") result = "tie";
  else if (verdict === runId) result = "won";
  else if (verdict !== null) result = "lost";
  const score = overalls.length ? overalls.reduce((sum, value) => sum + value, 0) / overalls.length : null;
  return { result, score };
}

/** A run's own tests (`npm test`): pass and count, reported but not scored. */
export function ownTestsOf(grade) {
  const own = isRec(grade?.ownTests) ? grade.ownTests : null;
  if (!own) return null;
  return {
    npmTestPassed: own.npmTestPassed === true,
    count: isNum(own.count) ? own.count : null,
  };
}

/** The fault-handling score as a percent 0-100, with the faults group as fallback. */
export function faultScorePercent(hidden) {
  if (!isRec(hidden)) return null;
  const direct = normalizePassRate(hidden.faultScore);
  return direct !== null ? direct : normalizePassRate(hidden.groups?.faults?.passRate);
}
