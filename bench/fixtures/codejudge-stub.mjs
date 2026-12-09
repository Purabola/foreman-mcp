#!/usr/bin/env node
// A stand-in for the Ballast code-review judge. It reads the prompt on stdin,
// refuses a prompt that leaks a run id or a tool name, then prints a fixed JSON
// reply. The preferred side comes from BENCH_JUDGE_PREFER: a comma-separated
// list consumed one entry per call through BENCH_JUDGE_STUB_STATE, so a test
// can make the two swapped rounds agree ("A,B") or disagree ("A,A").
import fs from "node:fs";

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const problems = [];
if (/\b\d{8}-\d{6}-[A-Za-z]-[a-z0-9]{4}\b/.test(prompt)) problems.push("prompt contains a run id");
for (const [pattern, label] of [
  [/foreman/i, "foreman"],
  [/claude/i, "Claude"],
  [/deepseek/i, "DeepSeek"],
  [/opencode/i, "opencode"],
]) {
  if (pattern.test(prompt)) problems.push(`prompt contains ${label}`);
}
for (const needed of ["SPEC.md", "/A", "/B"]) {
  if (!prompt.includes(needed)) problems.push(`prompt has no ${needed} path`);
}
if (problems.length > 0) {
  console.error(`codejudge-stub: ${problems.join("; ")}`);
  process.exit(1);
}

const sequence = String(process.env.BENCH_JUDGE_PREFER ?? "A")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const stateFile = process.env.BENCH_JUDGE_STUB_STATE;
let index = 0;
if (stateFile) {
  let seen = 0;
  try {
    seen = Number(fs.readFileSync(stateFile, "utf8")) || 0;
  } catch {
    seen = 0;
  }
  index = seen % sequence.length;
  fs.writeFileSync(stateFile, String(seen + 1));
}
const preferred = sequence[index] ?? "A";
if (!["A", "B", "tie"].includes(preferred)) {
  console.error(`codejudge-stub: bad BENCH_JUDGE_PREFER entry ${preferred}`);
  process.exit(1);
}

const reply = {
  A: {
    errorHandling: 7,
    structure: 6,
    testQuality: 6,
    specCoverage: 7,
    overall: 6,
    gaps: ["src/policy.ts: the heat guard has no hysteresis"],
    notes: "Stub A: steady structure with one policy gap.",
  },
  B: {
    errorHandling: 6,
    structure: 7,
    testQuality: 7,
    specCoverage: 6,
    overall: 6,
    gaps: ["src/cli.ts: exit code 3 is not used when the socket is refused"],
    notes: "Stub B: clean layout, weaker coverage.",
  },
  preferred,
};
process.stdout.write(`${JSON.stringify(reply)}\n`);
