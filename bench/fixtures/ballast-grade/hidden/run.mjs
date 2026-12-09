#!/usr/bin/env node
// A stand-in for the Ballast hidden suite. It obeys the hidden runner CLI
// (`--ws <dir> --out <file> [--grep <regex>]`), needs the built entry points,
// and writes a canned Ballast hidden.json with groups and a fault score.
import fs from "node:fs";
import path from "node:path";

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const ws = argValue("--ws");
const out = argValue("--out");
if (!ws || !out) {
  console.error("stub-ballast-hidden: usage: run.mjs --ws <dir> --out <file> [--grep <regex>]");
  process.exit(2);
}
for (const entry of ["daemon.js", "cli.js"]) {
  if (!fs.existsSync(path.join(ws, "dist", entry))) {
    console.error(`stub-ballast-hidden: no dist/${entry} in ${ws}`);
    process.exit(2);
  }
}

// group: [total, failed]
const counts = {
  protocol: [10, 2],
  policy: [12, 2],
  schedule: [10, 1],
  persistence: [8, 1],
  faults: [12, 3],
  cli: [5, 0],
  lifecycle: [3, 0],
};

const groups = {};
const tests = [];
for (const [group, [total, failed]] of Object.entries(counts)) {
  const passed = total - failed;
  groups[group] = {
    passed,
    failed,
    total,
    passRate: Math.round((passed / total) * 10_000) / 10_000,
  };
  for (let i = 0; i < total; i += 1) {
    const ok = i < passed;
    tests.push({
      id: `stub-${group}-${String(i + 1).padStart(2, "0")}`,
      group,
      title: `${group}: fixture check ${i + 1}`,
      status: ok ? "passed" : "failed",
      durationMs: ok ? 30 + i : 0,
      error: ok ? null : `fixture failure ${group} ${i + 1}`,
    });
  }
}

const total = Object.values(groups).reduce((sum, g) => sum + g.total, 0);
const passed = Object.values(groups).reduce((sum, g) => sum + g.passed, 0);
const failed = total - passed;
const report = {
  total,
  passed,
  failed,
  skipped: 0,
  passRate: Math.round((passed / total) * 10_000) / 10_000,
  durationMs: 1234,
  tests,
  groups,
  faultScore: groups.faults.passRate,
};

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(`stub-ballast-hidden: ${passed}/${total} passed -> ${out}`);
