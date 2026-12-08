#!/usr/bin/env node
// A stand-in for the blind judge model. It reads the prompt from stdin, checks
// that both builds have image paths and that nothing identifying leaked into
// the prompt, then prints a fixed JSON reply. Exit 1 when the prompt leaks.
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const forbidden = [
  { pattern: /\bforeman\b/i, label: "foreman" },
  { pattern: /\bclaude\s+code\b/i, label: "Claude Code" },
  { pattern: /\bclaude\b/i, label: "claude" },
  { pattern: /\barm\b/i, label: "arm" },
  { pattern: /20261201-100000-F-a1b2/, label: "run id 20261201-100000-F-a1b2" },
  { pattern: /20261201-103000-C-c3d4/, label: "run id 20261201-103000-C-c3d4" },
  { pattern: /20261201-110000-C-e5f6/, label: "run id 20261201-110000-C-e5f6" },
  { pattern: /20261201-113000-F-g7h8/, label: "run id 20261201-113000-F-g7h8" },
];

const problems = [];
for (const { pattern, label } of forbidden) {
  if (pattern.test(prompt)) problems.push(`prompt contains ${label}`);
}

for (const side of ["A", "B"]) {
  for (const name of ["shot-1.png", "shot-4.png", "frame-01.png", "frame-10.png"]) {
    if (!prompt.includes(`${side}/${name}`)) problems.push(`prompt has no ${side}/${name} path`);
  }
}

if (problems.length > 0) {
  console.error(`judge-stub: ${problems.join("; ")}`);
  process.exit(1);
}

const reply = {
  A: { look: 6, readability: 7, alive: 5, overall: 6, notes: "Stub A: a plain but readable court." },
  B: { look: 8, readability: 8, alive: 7, overall: 8, notes: "Stub B: stronger look and more motion." },
};
process.stdout.write(`${JSON.stringify(reply)}\n`);
