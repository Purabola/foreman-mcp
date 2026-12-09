// The blind code-review judge for Ballast: copies both workspaces into a
// neutral temp folder, asks a separate Opus session to score them as Build A
// and Build B, runs a second round with the labels swapped, and writes
// <root>/judge-ballast/<pairId>.json. See docs/benchmark-ballast.md, "Grading".
//
// Neither the prompt nor the copied paths may identify the arm or the run.
// Names of the tools and models are replaced by "[name]" in the copied text.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JUDGE_MODEL, extractJsonObject, runJudge, unwrapResultEnvelope } from "./judge.mjs";
import { exists, readJson, writeJson } from "./util.mjs";

const SIDES = ["A", "B"];
const DIMENSIONS = ["errorHandling", "structure", "testQuality", "specCoverage", "overall"];
const ALLOWED_TOOLS = ["Read", "Glob", "Grep"];
const MAX_FILE_BYTES = 200 * 1024;
const MAX_GAPS = 5;

// Directories dropped at any depth: generated output, dependencies, version
// control and harness bookkeeping never help the review and can leak names.
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".foreman", "coverage"]);
// File names that would tell the judge who wrote the build.
const FORBIDDEN_NAME = /foreman|claude|opencode/i;
const NAMES = /\b(foreman|claude\s+code|claude|opus|deepseek|opencode|anthropic)\b/gi;
const REDACTED = "[name]";

export async function judgeCodePair({ root, pairId, task, log = (line) => console.log(line) }) {
  const scheduleFile = path.join(root, task.scheduleFile);
  const schedule = readJson(scheduleFile);
  const pair = (schedule.pairs ?? []).find((entry) => entry.id === pairId);
  if (!pair) throw new Error(`pair ${pairId} is not in ${scheduleFile}`);
  const foremanRun = pair.runs?.F;
  const plainRun = pair.runs?.C;
  if (!foremanRun || !plainRun) throw new Error(`pair ${pairId} needs both runs in ${scheduleFile}`);

  const specSource = await findSpecFile({ task, root, runIds: [foremanRun, plainRun] });
  const runWs = (runId) => path.join(root, "runs", runId, "ws");

  // Round 1 gets a random A/B assignment; round 2 swaps the two labels.
  const flipped = crypto.randomInt(2) === 1;
  const roundLabels = [
    { A: flipped ? plainRun : foremanRun, B: flipped ? foremanRun : plainRun },
    { A: flipped ? foremanRun : plainRun, B: flipped ? plainRun : foremanRun },
  ];

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bench-codejudge-"));
  const rounds = [];
  let usedStub = false;
  try {
    for (let index = 0; index < roundLabels.length; index += 1) {
      const labels = roundLabels[index];
      const roundDir = path.join(tempDir, `round-${index + 1}`);
      await fsp.mkdir(roundDir, { recursive: true });
      await fsp.copyFile(specSource, path.join(roundDir, "SPEC.md"));
      for (const side of SIDES) {
        await copyReviewableBuild({ wsDir: runWs(labels[side]), destDir: path.join(roundDir, side) });
      }

      const prompt = buildCodeJudgePrompt({ roundDir });
      const judged = await judgeRound({
        prompt,
        roundDir,
        rawFile: path.join(root, task.judgeDir, `${pairId}.round-${index + 1}.raw.txt`),
        roundNumber: index + 1,
        log,
      });
      usedStub = usedStub || judged.stub;
      rounds.push({ labels, scores: { A: judged.scores.A, B: judged.scores.B }, preferred: judged.preferred });
      log(
        `judge-code: round ${index + 1} preferred ${judged.preferred}` +
          (judged.preferred === "tie" ? "" : ` (${labels[judged.preferred]})`),
      );
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  const mapped = rounds.map((round) => (round.preferred === "tie" ? null : round.labels[round.preferred]));
  const agree = mapped[0] !== null && mapped[0] === mapped[1];
  const verdict = agree ? mapped[0] : "tie";
  const record = {
    pairId,
    task: "ballast",
    rounds,
    verdict,
    agree,
    model: usedStub ? "stub" : JUDGE_MODEL,
    at: Date.now(),
    stub: usedStub,
  };
  const file = path.join(root, task.judgeDir, `${pairId}.json`);
  await writeJson(file, record);
  log(`judge-code: wrote ${file} (verdict ${verdict}${agree ? "" : ", rounds disagreed"})`);
  return record;
}

// The original SPEC.md lives in the task repo. A run's workspace holds a copy
// (makeWorkspace copies the whole start repo), so it is the fallback for tests
// that do not have the real Ballast task folder.
async function findSpecFile({ task, root, runIds }) {
  const candidates = [path.join(task.taskDir, task.specFile)];
  for (const runId of runIds) candidates.push(path.join(root, "runs", runId, "ws", task.specFile));
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new Error(`no ${task.specFile} found for ${task.name} (looked at ${candidates.join(", ")})`);
}

async function judgeRound({ prompt, roundDir, rawFile, roundNumber, log }) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const { stub, text } = await runJudge({ prompt, tempDir: roundDir, allowedTools: ALLOWED_TOOLS });
    try {
      const parsed = parseCodeJudgeReply(text);
      return { stub, scores: { A: parsed.A, B: parsed.B }, preferred: parsed.preferred };
    } catch (error) {
      lastError = error;
      log(
        `judge-code: round ${roundNumber} reply was unusable (${error.message})` +
          `${attempt === 1 ? "; retrying once" : ""}`,
      );
    }
  }
  await fsp.mkdir(path.dirname(rawFile), { recursive: true });
  await fsp.writeFile(rawFile, `${prompt}\n\n--- error ---\n\n${String(lastError?.message ?? "")}\n`);
  throw new Error(`judge reply for round ${roundNumber} could not be parsed: ${lastError?.message}`);
}

// Copies one build's reviewable text into destDir. Returns the relative paths
// written. Binary files, very large files, generated output and anything that
// names a tool or model are left out; the rest has names redacted.
export async function copyReviewableBuild({ wsDir, destDir }) {
  const copied = [];
  await fsp.mkdir(destDir, { recursive: true });
  if (!(await exists(wsDir))) return copied;

  const walk = async (fromDir, toDir, prefix) => {
    const entries = await fsp.readdir(fromDir, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      const rel = `${prefix}${name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name.toLowerCase()) || FORBIDDEN_NAME.test(name)) continue;
        const childTo = path.join(toDir, name);
        await fsp.mkdir(childTo, { recursive: true });
        await walk(path.join(fromDir, name), childTo, `${rel}/`);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!reviewableName(name)) continue;
      const source = path.join(fromDir, name);
      const stat = await fsp.stat(source);
      if (stat.size > MAX_FILE_BYTES) continue;
      const buffer = await fsp.readFile(source);
      if (isBinary(buffer)) continue;
      const text = buffer.toString("utf8");
      await fsp.writeFile(path.join(toDir, name), redactNames(text));
      copied.push(rel);
    }
  };

  await walk(wsDir, destDir, "");
  return copied;
}

function reviewableName(name) {
  const lower = name.toLowerCase();
  if (lower === "agents.md" || lower === "spec.md") return false;
  if (lower.endsWith(".log")) return false;
  if (FORBIDDEN_NAME.test(name)) return false;
  return true;
}

function isBinary(buffer) {
  const window = buffer.subarray(0, 8192);
  return window.includes(0);
}

export function redactNames(text) {
  return String(text).replace(NAMES, REDACTED);
}

export function buildCodeJudgePrompt({ roundDir }) {
  const spec = path.join(roundDir, "SPEC.md");
  const lines = [];
  lines.push(
    "You are reviewing two implementations of the same program, Build A and Build B. Two different people wrote them from the same specification. Judge only the code you can read; do not guess who wrote it.",
    "",
    `The specification is ${spec}. Read it first.`,
    `Build A is the folder ${path.join(roundDir, "A")}.`,
    `Build B is the folder ${path.join(roundDir, "B")}.`,
    "",
    "Read the spec and the code in both folders with the Read, Glob and Grep tools. Ignore generated output and dependency folders if you meet them.",
    "",
    "Score each build from 1 to 10 on five dimensions.",
    "",
    "errorHandling - how the code copes with things going wrong: bad input, device faults, timeouts, partial or corrupt files, disconnects.",
    "  2: errors are ignored, swallowed or crash the program.",
    "  5: the common cases are handled, but some faults are unhandled or a failure stops the program.",
    "  9: bad input, device faults and corrupt state are all handled, retried or reported, and the program keeps running.",
    "",
    "structure - how well the code is organised: clear modules, small functions, no duplicated rules, readable names.",
    "  2: one giant file or tangled code that is hard to follow.",
    "  5: reasonable files and names, with some duplication or a few oversized functions.",
    "  9: clean separation between protocol, policy, schedule, persistence and the CLI, with no duplicated rules.",
    "",
    "testQuality - the tests the build ships: do they check real behaviour from the spec, and would they fail if the code were wrong?",
    "  2: no tests, or tests that only check the program starts.",
    "  5: some useful tests, but large parts of the spec are untested.",
    "  9: tests cover the main behaviours of every area, with clear assertions and no dependence on luck or timing.",
    "",
    "specCoverage - how much of the specification the code actually implements, as you can see from the code and its tests.",
    "  2: large parts of the protocol, policy, schedule or persistence are missing.",
    "  5: the core works, but several spec rules are missing or wrong.",
    "  9: nearly every rule and error code in the spec is implemented, including the awkward cases.",
    "",
    "overall - one score for the build as a whole, in light of the other four.",
    "  2: far from usable.",
    "  5: a working start with real gaps.",
    "  9: a complete, careful implementation.",
    "",
    "For each build, list up to 5 concrete gaps against the specification that you can see in the code. Each gap must name the file path where the problem is (for example \"src/policy.ts: the heat guard ignores tempC <= 37\").",
    "Write one or two sentences of notes per build.",
    "Then say which build you prefer overall: \"A\", \"B\" or \"tie\".",
    "",
    "Shorter code is fine when it is correct; do not reward length.",
    "",
    "Reply with ONLY a JSON object and no other text:",
    '{"A":{"errorHandling":n,"structure":n,"testQuality":n,"specCoverage":n,"overall":n,"gaps":["path: what is missing"],"notes":"..."},"B":{"errorHandling":n,"structure":n,"testQuality":n,"specCoverage":n,"overall":n,"gaps":["path: what is missing"],"notes":"..."},"preferred":"A"|"B"|"tie"}',
  );
  return `${lines.join("\n")}\n`;
}

export function parseCodeJudgeReply(raw) {
  const text = unwrapResultEnvelope(raw);
  const object = extractJsonObject(text);
  return normalizeCodeJudgeReply(object);
}

export function normalizeCodeJudgeReply(object) {
  const result = { preferred: object?.preferred };
  if (!["A", "B", "tie"].includes(result.preferred)) {
    throw new Error(`reply preferred is not "A", "B" or "tie": ${JSON.stringify(result.preferred)}`);
  }
  for (const side of SIDES) {
    const entry = object?.[side];
    if (!entry || typeof entry !== "object") throw new Error(`reply has no scores for build ${side}`);
    const row = {};
    for (const dimension of DIMENSIONS) {
      const value = Number(entry[dimension]);
      if (!Number.isFinite(value) || value < 1 || value > 10) {
        throw new Error(`score ${side}.${dimension} is not a number from 1 to 10: ${JSON.stringify(entry[dimension])}`);
      }
      row[dimension] = Math.round(value * 10) / 10;
    }
    const gaps = Array.isArray(entry.gaps)
      ? entry.gaps
          .filter((gap) => typeof gap === "string" && gap.trim())
          .slice(0, MAX_GAPS)
          .map((gap) => gap.trim())
      : [];
    row.gaps = gaps;
    row.notes = typeof entry.notes === "string" ? entry.notes.trim() : "";
    result[side] = row;
  }
  return result;
}
