// The schedule's spread rule: how many points of the Claude five-hour window
// the last finished pair used, from its own limit files.
import fs from "node:fs";
import path from "node:path";
import { windowReset } from "./limits.mjs";

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The larger use of the pair's two runs, or null when it is unknown. A pair
// with a run whose window started over (the percent fell, or the reset time
// moved) is ignored: its readings belong to two windows, so the difference says
// nothing about use.
export function pairDeltaPct(root, pair) {
  let delta = null;
  for (const arm of ["F", "C"]) {
    const id = pair.runs[arm];
    if (!id) continue;
    const before = readJsonOrNull(path.join(root, "runs", id, "raw", "limits-before.json"))?.claude?.fiveHour;
    const after = readJsonOrNull(path.join(root, "runs", id, "raw", "limits-after.json"))?.claude?.fiveHour;
    if (windowReset(before, after)) return null;
    const a = before?.pct;
    const b = after?.pct;
    if (typeof a !== "number" || typeof b !== "number") continue;
    const used = b - a;
    if (delta === null || used > delta) delta = used;
  }
  return delta;
}
