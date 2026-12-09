// Load one bench root into the results.json object: per-run metrics plus grade,
// judge and playtest data, per-arm medians and the verdict ratios.
//
// One report is one task (--task shuttle|ballast). Runs are filtered by
// metrics.task, the pair schedule comes from the task's own schedule file, and
// the quality data differs: Shuttle has screenshots + a judge + the playtest,
// Ballast has the hidden suite per group and a two-round code review.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getTask } from "../tasks.mjs";
import { BALLAST_GROUPS, codeReview, faultScorePercent, groupPercents, ownTestsOf } from "./ballast.mjs";
import { normalizePassRate, ratioOfMedians, spread } from "./stats.mjs";

const FLAG_ORDER = ["over-concurrency", "cap-hit", "modelUsage-mismatch", "no-final-result"];

async function readJsonMaybe(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`cannot read ${path}: ${err.message}`);
  }
}

async function listRunIds(runsDir) {
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw new Error(`cannot list ${runsDir}: ${err.message}`);
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function runFlags(run) {
  const flags = [];
  const push = (flag) => {
    if (typeof flag === "string" && flag && !flags.includes(flag)) flags.push(flag);
  };
  if (Array.isArray(run.metrics?.flags)) run.metrics.flags.forEach(push);
  if (run.metrics?.wall?.capHit === true) push("cap-hit");
  if (run.metrics?.process?.overConcurrency === true) push("over-concurrency");
  if ((run.metrics?.process?.peakConcurrency ?? 0) > 3) push("over-concurrency");
  if (run.metrics?.builders?.modelUsageCrossCheck?.match === false) push("modelUsage-mismatch");
  flags.sort((a, b) => {
    const ia = FLAG_ORDER.indexOf(a);
    const ib = FLAG_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  return flags;
}

function scoreForRun(runs, runId, scores) {
  for (const label of Object.keys(scores ?? {})) {
    if (runs?.[label] === runId) return scores[label] ?? null;
  }
  return null;
}

function mostCommon(values) {
  const counts = new Map();
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

// armStats(arm, runs, { ballast }). The Ballast fields (fault score, per-group
// medians, code-review verdicts, own test counts) are added only for Ballast so
// a Shuttle results.json keeps exactly the shape it had.
function armStats(arm, runs, { ballast = false } = {}) {
  const of = (path) => runs.map(path);
  const tokenMedians = (part) => {
    const out = {};
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      out[key] = spread(of((run) => run.metrics?.[part]?.tokens?.[key])).median;
    }
    return out;
  };
  const stats = {
    n: runs.length,
    wallMs: spread(of((run) => run.metrics?.wall?.ms)),
    costUsd: spread(of((run) => run.metrics?.totals?.costUsd)),
    claude5hDelta: spread(of((run) => run.metrics?.limits?.claude?.fiveHour?.delta)),
    claude7dDelta: spread(of((run) => run.metrics?.limits?.claude?.sevenDay?.delta)),
    goRollingDelta: spread(of((run) => run.metrics?.limits?.go?.rolling?.delta)),
    goWeeklyDelta: spread(of((run) => run.metrics?.limits?.go?.weekly?.delta)),
    hiddenPassRate: spread(of((run) => run.hiddenPassRate)),
    judgeOverall: spread(of((run) => run.judge?.overall)),
    playtestFeel: spread(of((run) => run.playtest?.feel)),
    tokens: {
      orchestrator: tokenMedians("opus"),
      builders: tokenMedians("builders"),
    },
  };
  if (!ballast) return stats;

  const codeReviewOf = (result) => runs.filter((run) => run.codeReview?.result === result).length;
  return {
    ...stats,
    faultScore: spread(of((run) => run.faultScore)),
    groups: Object.fromEntries(
      BALLAST_GROUPS.map((name) => [name, spread(of((run) => run.groups?.[name]))]),
    ),
    codeReview: {
      wins: codeReviewOf("won"),
      losses: codeReviewOf("lost"),
      ties: codeReviewOf("tie"),
    },
    ownTestCount: spread(of((run) => run.ownTests?.count)),
    ownTestsPassed: runs.filter((run) => run.ownTests?.npmTestPassed === true).length,
  };
}

export async function buildResults({ root, benchDir, includePilot = false, task = "shuttle", now = Date.now() }) {
  // The descriptor may be given by name or passed in already loaded.
  const descriptor = typeof task === "string" ? getTask(task) : task;
  const ballast = descriptor.grade === "ballast";

  const warnings = [];
  const schedule = await readJsonMaybe(join(root, descriptor.scheduleFile));
  if (!schedule) warnings.push(`no ${descriptor.scheduleFile} in ${root}`);

  const pairByRun = new Map();
  for (const pair of schedule?.pairs ?? []) {
    for (const arm of ["F", "C"]) {
      const runId = pair.runs?.[arm];
      if (runId) pairByRun.set(runId, pair.id);
    }
  }

  // Judge (and playtest, Shuttle only) files change once per pair; read each at
  // most once while walking the runs.
  const pairFiles = new Map();
  const pairFile = async (dirName, pairId, kind) => {
    const key = `${dirName}/${pairId}/${kind}`;
    if (!pairFiles.has(key)) {
      pairFiles.set(key, await readJsonMaybe(join(root, dirName, `${pairId}.json`)));
    }
    return pairFiles.get(key);
  };

  const runs = [];
  for (const dirName of await listRunIds(join(root, "runs"))) {
    const metrics = await readJsonMaybe(join(root, "runs", dirName, "metrics.json"));
    if (!metrics) {
      warnings.push(`skipped ${dirName}: no metrics.json`);
      continue;
    }
    const id = typeof metrics.id === "string" ? metrics.id : dirName;
    const arm = metrics.arm === "F" || metrics.arm === "C" ? metrics.arm : null;
    if (!arm) {
      warnings.push(`skipped ${id}: unknown arm ${JSON.stringify(metrics.arm)}`);
      continue;
    }
    // metrics.json carries the task; a file from before Ballast existed means
    // Shuttle.
    const metricsTask = typeof metrics.task === "string" && metrics.task ? metrics.task : "shuttle";
    if (metricsTask !== descriptor.name) {
      warnings.push(`skipped ${id}: ${metricsTask} run (this report is ${descriptor.name})`);
      continue;
    }
    const pilot = metrics.pilot === true || id.startsWith("dry-");
    if (pilot && !includePilot) {
      warnings.push(
        `excluded ${id}: ${id.startsWith("dry-") ? "dry run" : "pilot run"} (use --include-pilot)`,
      );
      continue;
    }
    if (!includePilot && (metrics.dryRun === true || metrics.smoke === true)) {
      warnings.push(`excluded ${id}: dry or smoke run (use --include-pilot)`);
      continue;
    }

    const pairId = pairByRun.get(id) ?? null;
    const grade = await readJsonMaybe(join(root, "runs", id, "grade", "grade.json"));
    const hiddenPassRate = normalizePassRate(grade?.hidden?.passRate);

    if (ballast) {
      const judgeFile = pairId ? await pairFile(descriptor.judgeDir, pairId, "judge") : null;
      runs.push({
        metrics: { ...metrics, arm },
        hiddenPassRate,
        groups: groupPercents(grade?.hidden?.groups),
        faultScore: faultScorePercent(grade?.hidden),
        ownTests: ownTestsOf(grade),
        codeReview: codeReview(judgeFile, id),
        pairId,
        flags: runFlags({ metrics }),
      });
      continue;
    }

    const judgeFile = pairId ? await pairFile(descriptor.judgeDir, pairId, "judge") : null;
    const playtestFile = pairId ? await pairFile("playtest", pairId, "playtest") : null;
    const judge = scoreForRun(judgeFile?.labels, id, judgeFile?.scores);
    const playtest = scoreForRun(playtestFile?.labels, id, playtestFile?.scores);

    runs.push({
      metrics: { ...metrics, arm },
      hiddenPassRate,
      judge: judge
        ? {
            look: judge.look ?? null,
            readability: judge.readability ?? null,
            alive: judge.alive ?? null,
            overall: judge.overall ?? null,
          }
        : null,
      playtest: playtest ? { feel: playtest.feel ?? null, notes: playtest.notes ?? null } : null,
      pairId,
      flags: runFlags({ metrics }),
    });
  }

  runs.sort((a, b) => a.metrics.id.localeCompare(b.metrics.id));

  const byArm = { F: runs.filter((run) => run.metrics.arm === "F"), C: runs.filter((run) => run.metrics.arm === "C") };
  const stats = {
    F: armStats("F", byArm.F, { ballast }),
    C: armStats("C", byArm.C, { ballast }),
  };

  const ratioFor = (path) =>
    ratioOfMedians(
      byArm.F.map((run) => path(run)),
      byArm.C.map((run) => path(run)),
    );
  const ratios = {
    time: ratioFor((run) => run.metrics?.wall?.ms),
    cost: ratioFor((run) => run.metrics?.totals?.costUsd),
    claudeLimit: ratioFor((run) => run.metrics?.limits?.claude?.fiveHour?.delta),
    hidden: ratioFor((run) => run.hiddenPassRate),
  };

  const benchPrices = benchDir ? await readJsonMaybe(join(benchDir, "prices.json")) : null;
  const runPrices = runs.map((run) => run.metrics.prices).filter(Boolean);
  const prices = {
    // The shared price table owns the date when it exists; run metrics fill in otherwise.
    date: benchPrices?.date ?? mostCommon(runPrices.map((p) => p.date)) ?? null,
    source: mostCommon(runPrices.map((p) => p.source)) ?? null,
    table: benchPrices ?? null,
  };

  const results = {
    generatedAt: new Date(now).toISOString(),
    task: descriptor.name,
    root,
    prices,
    runs: runs.map((run) => ({
      ...run.metrics,
      hiddenPassRate: run.hiddenPassRate,
      ...(ballast
        ? {
            groups: run.groups,
            faultScore: run.faultScore,
            ownTests: run.ownTests,
            codeReview: run.codeReview,
          }
        : { judge: run.judge, playtest: run.playtest }),
      pairId: run.pairId,
    })),
    arms: stats,
    ratios,
    flags: runs
      .filter((run) => run.flags.length > 0)
      .map((run) => ({ runId: run.metrics.id, flags: run.flags })),
  };

  return { results, warnings };
}
