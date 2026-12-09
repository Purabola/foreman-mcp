#!/usr/bin/env node
// A stub for `claude -p` in the judge tests (BENCH_JUDGE_CMD). Reads the
// prompt on stdin. STUB_JUDGE=quality prefers the side whose diff contains
// GOOD; STUB_JUDGE=A always prefers side A (position bias). Prints a
// `--output-format json` envelope. It also saves each prompt it got.
import fs from "node:fs";
let prompt = "";
process.stdin.on("data", (d) => { prompt += d; }).on("end", () => {
  if (process.env.STUB_PROMPTS) fs.appendFileSync(process.env.STUB_PROMPTS, `${JSON.stringify(prompt)}\n`);
  const fileOf = (side) => prompt.split(`Side ${side} files:\n`)[1].split("\n")[0].replace(/^- /, "");
  const good = (side) => fs.readFileSync(fileOf(side), "utf8").includes("GOOD");
  const mode = process.env.STUB_JUDGE || "quality";
  const preferred = mode === "A" ? "A" : good("A") ? "A" : good("B") ? "B" : "tie";
  const row = (s) => ({ correctness: s === preferred ? 9 : 5, edgeCases: 6, quality: 7, completeness: 8, notes: `side ${s}` });
  const reply = { A: row("A"), B: row("B"), preferred, reason: "stub" };
  process.stdout.write(JSON.stringify({ type: "result", result: "```json\n" + JSON.stringify(reply) + "\n```" }));
});
