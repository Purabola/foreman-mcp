#!/usr/bin/env node
// Builder-bench summary from the run folders and judge files.
//
//   node bench/builders/report.mjs [--root <dir>]
//
// Prints a markdown table and writes <root>/report.md and <root>/report.json.
// The latest run per task|model|rep counts; folders without result.json
// (running or aborted runs) are left out.
import fs from "node:fs";
import path from "node:path";
import { parseArgs, benchRoot, writeJson } from "./lib/common.mjs";
import { buildReport, renderMarkdown } from "./lib/report.mjs";

function main(argv) {
  const args = parseArgs(argv, { root: "string", help: "bool" });
  if (args.help) { console.log("usage: node bench/builders/report.mjs [--root dir]"); return 0; }
  const root = benchRoot(args.root);
  const report = buildReport(root);
  const md = renderMarkdown(report);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "report.md"), md);
  writeJson(path.join(root, "report.json"), report);
  console.log(md);
  console.log(`report: ${path.join(root, "report.md")} and report.json`);
  return 0;
}

try { process.exit(main(process.argv.slice(2))); }
catch (e) { console.error(`report.mjs: ${e.message}`); process.exit(1); }
