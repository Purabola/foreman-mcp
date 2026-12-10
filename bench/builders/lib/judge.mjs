// The blind A/B judge for the builder bench: pairs deepseek rep i with ember
// rep i, copies only the screenshots (visual) or the diffs (code) into a
// neutral temp folder, asks Opus through `claude -p` (read-only, no MCP
// servers; bench/lib/grade/judge.mjs runJudge), and runs every pair twice
// with A and B swapped. A verdict counts only when both orders prefer the
// same model; otherwise the pair is a tie.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runJudge, extractJsonObject, unwrapResultEnvelope, JUDGE_MODEL } from "../../lib/grade/judge.mjs";
import { MODELS, DEFAULT_MODELS, readJson, writeJson } from "./common.mjs";

export const DIMENSIONS = ["correctness", "edgeCases", "quality", "completeness"];
export const PAIR_MODELS = DEFAULT_MODELS;
const SIDES = ["A", "B"];

// Pairs for one task: model A rep i with model B rep i, both finished
// (deepseek and ember unless `models` names two other keys).
export function pairsFor(results, task, models = PAIR_MODELS) {
  const pairs = [];
  const reps = new Set([...results.values()].filter((r) => r.task === task).map((r) => r.rep));
  for (const rep of [...reps].sort((a, b) => a - b)) {
    const runs = Object.fromEntries(models.map((m) => [m, results.get(`${task}|${m}|${rep}`)]));
    if (models.every((m) => runs[m])) pairs.push({ task, rep, runs, models: [...models] });
  }
  return pairs;
}

// Words that could name the model or the run, for scrubbing diffs.
export function identifyingTerms(result) {
  const terms = new Set(["deepseek", "ember", "muse", ...Object.values(MODELS)]);
  for (const k of ["runId", "taskId", "runDir", "project", "worktree", "branch"]) if (result?.[k]) terms.add(String(result[k]));
  return [...terms].filter(Boolean).sort((a, b) => b.length - a.length);
}
export function scrub(text, terms) {
  let out = String(text);
  for (const t of terms) {
    const lit = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Plain words only as whole words: "ember" must not hit "remember".
    out = out.replace(new RegExp(/^\w+$/.test(t) ? `\\b${lit}\\b` : lit, "gi"), "[redacted]");
  }
  return out;
}

// The judged files of one run, copied into `dest` under neutral names.
export function copySide(kind, result, dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (kind === "code") {
    const src = path.join(result.runDir, "diff.patch");
    const text = fs.existsSync(src) ? fs.readFileSync(src, "utf8") : "";
    const file = path.join(dest, "diff.patch");
    fs.writeFileSync(file, scrub(text, identifyingTerms(result)) || "(empty diff: no changes)\n");
    return [file];
  }
  let shots = (result.hidden?.shots || []).filter((f) => fs.existsSync(f));
  if (!shots.length) {
    const dir = path.join(result.runDir, "shots");
    try { shots = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort().map((f) => path.join(dir, f)); } catch { shots = []; }
  }
  return shots.map((src, i) => {
    const name = /^[\w.-]+\.png$/i.test(path.basename(src)) ? path.basename(src) : `shot-${i + 1}.png`;
    const file = path.join(dest, name);
    fs.copyFileSync(src, file);
    return file;
  });
}

export function buildPrompt({ kind, spec, files }) {
  const what = kind === "visual"
    ? "Each side has screenshots taken by one fixed test script at a fixed viewport; files with the same name show the same state."
    : "Each side has diff.patch: the full change that side made to the same starting repository (a git diff). Read all of it; for a long file, read on with an offset.";
  const quality = kind === "visual"
    ? "quality: visual quality: layout, hierarchy, contrast, spacing, polish, legibility."
    : "quality: code quality: clear structure, naming, no dead or duplicated code, sensible tests.";
  const lines = [
    "You are judging two implementations, A and B, of the same task spec. Two different builders made them from the same spec. Judge only what you see; do not guess who made them.",
    "",
    what,
    "Open every file with the Read tool before you judge. You may only read; do not run anything.",
    "",
    ...SIDES.flatMap((s) => [`Side ${s} files:`, ...(files[s].length ? files[s].map((f) => `- ${f}`) : ["- (none: this side produced nothing to judge)"]), ""]),
    "## Task spec",
    String(spec).trim(),
    "",
    "## Rubric (score each side 1-10 on each item)",
    "correctness: does it do what the spec asks, exactly (names, behaviour, outputs)?",
    "edgeCases: empty, extreme, invalid and boundary inputs or states handled as the spec implies?",
    quality,
    "completeness: is every part of the spec there, or are parts missing or stubbed?",
    "  1-2: missing or broken. 5: works on the main path with clear gaps. 9-10: complete and careful.",
    "",
    "Then pick the side you prefer overall (\"A\", \"B\", or \"tie\" only if you truly cannot separate them) and give a short reason. Notes: one or two sentences per side.",
    "",
    "Reply with ONLY a JSON object and no other text:",
    '{"A":{"correctness":n,"edgeCases":n,"quality":n,"completeness":n,"notes":"..."},"B":{"correctness":n,"edgeCases":n,"quality":n,"completeness":n,"notes":"..."},"preferred":"A|B|tie","reason":"..."}',
  ];
  return `${lines.join("\n")}\n`;
}

export function parseVerdict(raw) {
  const obj = extractJsonObject(unwrapResultEnvelope(raw));
  const out = {};
  for (const side of SIDES) {
    const e = obj?.[side];
    if (!e || typeof e !== "object") throw new Error(`reply has no scores for side ${side}`);
    const row = { notes: typeof e.notes === "string" ? e.notes.trim() : "" };
    for (const d of DIMENSIONS) {
      const v = Number(e[d]);
      if (!Number.isFinite(v) || v < 1 || v > 10) throw new Error(`score ${side}.${d} is not 1-10: ${JSON.stringify(e[d])}`);
      row[d] = v;
    }
    out[side] = row;
  }
  const pref = String(obj.preferred ?? "").trim().toUpperCase();
  out.preferred = pref === "A" || pref === "B" ? pref : "tie";
  out.reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
  return out;
}

// The pair's verdict from its two orders: a winner only when both orders
// prefer the same model, else "tie".
export function combine(orders) {
  const picks = orders.map((o) => o.preferredModel);
  const agreed = picks.length === 2 && picks[0] === picks[1];
  return { winner: agreed && picks[0] !== "tie" ? picks[0] : "tie", agreed, picks };
}

// Mean score per model over both orders.
function meanScores(orders, models) {
  const out = {};
  for (const m of models) {
    const rows = orders.map((o) => o.scores[SIDES.find((s) => o.labels[s] === m)]);
    out[m] = Object.fromEntries(DIMENSIONS.map((d) => [d, rows.reduce((s, r) => s + r[d], 0) / rows.length]));
  }
  return out;
}

async function askOnce(prompt, tempDir, judgeFn) {
  const first = await judgeFn({ prompt, tempDir, allowedTools: ["Read"] });
  try { return { ...parseVerdict(first.text), stub: first.stub, raw: first.text }; }
  catch {
    const retry = await judgeFn({ prompt, tempDir, allowedTools: ["Read"] });
    return { ...parseVerdict(retry.text), stub: retry.stub, raw: retry.text };
  }
}

// Judge one pair, both orders. `firstA` fixes which model is A in the first
// order (random when not given).
export async function judgePair({ pair, kind, spec, judgeFn = runJudge, firstA = null }) {
  const models = pair.models || Object.keys(pair.runs);
  const a1 = firstA ?? models[crypto.randomInt(2)];
  const b1 = models.find((m) => m !== a1);
  const orders = [];
  for (const labels of [{ A: a1, B: b1 }, { A: b1, B: a1 }]) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-judge-"));
    try {
      const files = Object.fromEntries(SIDES.map((s) => [s, copySide(kind, pair.runs[labels[s]], path.join(tempDir, s))]));
      const prompt = buildPrompt({ kind, spec, files });
      const v = await askOnce(prompt, tempDir, judgeFn);
      orders.push({ labels, scores: { A: v.A, B: v.B }, preferred: v.preferred, preferredModel: v.preferred === "tie" ? "tie" : labels[v.preferred], reason: v.reason, stub: Boolean(v.stub) });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  const verdict = combine(orders);
  return {
    task: pair.task, rep: pair.rep, kind, judgeModel: orders.some((o) => o.stub) ? "stub" : JUDGE_MODEL,
    models, runs: Object.fromEntries(models.map((m) => [m, pair.runs[m].runId])),
    orders, ...verdict, scores: meanScores(orders, models), at: new Date().toISOString(),
  };
}

// The default pair keeps the plain name <task>-r<i>.json; any other pair gets
// <task>-r<i>-<a>-vs-<b>.json, so it never replaces or mixes with it.
const isDefaultPair = (models) => !models || (models.length === 2 && models[0] === PAIR_MODELS[0] && models[1] === PAIR_MODELS[1]);
export const judgeFile = (root, task, rep, models = null) =>
  path.join(root, "judge", isDefaultPair(models) ? `${task}-r${rep}.json` : `${task}-r${rep}-${models.join("-vs-")}.json`);
export const readJudge = (root, task, rep, models = null) => readJson(judgeFile(root, task, rep, models));
export const saveJudge = (root, record) => writeJson(judgeFile(root, record.task, record.rep, record.models), record);
