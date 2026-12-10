#!/usr/bin/env node
// Blind A/B judge for the builder bench.
//
//   node bench/builders/judge.mjs [--tasks a,b] [--pair a,b] [--root <dir>] [--dry-run] [--force]
//
// For each task whose task.json judge is "visual" or "code", deepseek rep i is
// paired with ember rep i (--pair names two other model keys, for example
// ember,ember-max; those verdicts go to <task>-r<i>-<a>-vs-<b>.json). Each pair is judged twice by Opus (`claude -p`,
// model claude-opus-5-5, Read tool only, no MCP servers) with A and B swapped;
// the pair has a winner only when both orders agree. Writes
// <root>/judge/<task>-r<i>.json; an existing file is kept unless --force.
// BENCH_JUDGE_CMD replaces `claude` with a stub command (tests).
import path from "node:path";
import { parseArgs, benchRoot, latestResults, loadTask, MODELS } from "./lib/common.mjs";
import { pairsFor, judgePair, saveJudge, readJudge, judgeFile, buildPrompt, PAIR_MODELS } from "./lib/judge.mjs";

const USAGE = "usage: node bench/builders/judge.mjs [--tasks a,b] [--pair a,b] [--root dir] [--dry-run] [--force]";

async function main(argv) {
  const args = parseArgs(argv, { tasks: "list", pair: "list", root: "string", "dry-run": "bool", force: "bool", help: "bool" });
  if (args.help) { console.log(USAGE); return 0; }
  const models = args.pair || PAIR_MODELS;
  if (models.length !== 2 || models[0] === models[1] || models.some((m) => !MODELS[m])) throw new Error(`--pair needs two different model keys from ${Object.keys(MODELS).join(", ")}`);
  const [ma, mb] = models;
  const root = benchRoot(args.root);
  const results = latestResults(root);
  const tasks = args.tasks || [...new Set([...results.values()].map((r) => r.task))].sort();
  let failures = 0;
  for (const name of tasks) {
    let task;
    try { task = loadTask(name); } catch (e) { console.log(`judge: skip ${name}: ${e.message}`); continue; }
    if (task.judge !== "visual" && task.judge !== "code") { console.log(`judge: skip ${name}: judge is ${task.judge ?? "null"}`); continue; }
    const pairs = pairsFor(results, name, models);
    if (!pairs.length) { console.log(`judge: skip ${name}: no rep has both a ${ma} and a ${mb} result`); continue; }
    for (const pair of pairs) {
      const file = judgeFile(root, name, pair.rep, models);
      if (!args.force && readJudge(root, name, pair.rep, models)) { console.log(`judge: keep ${file} (--force to redo)`); continue; }
      if (args["dry-run"]) {
        console.log(`judge: would judge ${name} r${pair.rep} (${task.judge}): ${pair.runs[ma].runId} vs ${pair.runs[mb].runId}, both orders -> ${file}`);
        const ph = (s) => (task.judge === "code" ? [`<tmp>/${s}/diff.patch`] : (pair.runs[ma].hidden?.shots || []).map((f) => `<tmp>/${s}/${path.basename(f)}`));
        if (pair === pairs[0]) console.log(`--- prompt (first order) ---\n${buildPrompt({ kind: task.judge, spec: task.spec, files: { A: ph("A"), B: ph("B") } })}---`);
        continue;
      }
      try {
        const record = await judgePair({ pair, kind: task.judge, spec: task.spec });
        saveJudge(root, record);
        console.log(`judge: ${name} r${pair.rep}: ${record.winner}${record.agreed ? "" : " (orders disagreed)"} -> ${file}`);
      } catch (e) {
        failures += 1;
        console.error(`judge: ${name} r${pair.rep} failed: ${e.message}`);
      }
    }
  }
  return failures ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code ?? 0), (e) => {
  console.error(`judge.mjs: ${e.message}`);
  process.exit(1);
});
