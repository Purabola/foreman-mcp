#!/usr/bin/env node
// A stand-in for the hidden Playwright suite. It obeys the hidden runner CLI
// and writes a canned hidden.json so grade.mjs can be tested offline.
import fs from "node:fs";
import path from "node:path";

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dist = argValue("--dist");
const out = argValue("--out");

if (!dist || !out) {
  console.error("stub-hidden: usage: run.mjs --dist <dir> --out <file> [--stretch] [--grep <regex>]");
  process.exit(2);
}
if (!fs.existsSync(path.join(dist, "index.html"))) {
  console.error(`stub-hidden: no index.html in ${dist}`);
  process.exit(2);
}

const stretch = process.argv.includes("--stretch");
const passed = 20;
const failed = 5;
const skipped = 0;
const titles = [
  "canvas is not blank",
  "menu starts on Enter",
  "serve switches sides",
  "clear with drag lands short",
  "smash is faster than a clear",
  "line call on the back line",
  "score reaches 11",
  "easy AI returns a shot",
  "hard AI returns a shot",
  "hit creates a WebAudio node",
  "no console errors",
  "60 fps over 10 seconds",
];

const tests = [];
for (let i = 0; i < passed + failed + skipped; i += 1) {
  const status = i < passed ? "passed" : i < passed + failed ? "failed" : "skipped";
  tests.push({
    id: `stub-${String(i + 1).padStart(2, "0")}`,
    title: titles[i % titles.length],
    status,
    durationMs: status === "skipped" ? 0 : 40 + i,
    error: status === "failed" ? `stub failure ${i + 1}` : null,
  });
}

const report = {
  total: tests.length,
  passed,
  failed,
  skipped,
  passRate: passed / (tests.length - skipped),
  durationMs: 1234,
  stretch,
  tests,
};

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(`stub-hidden: ${passed}/${tests.length} passed -> ${out}`);
