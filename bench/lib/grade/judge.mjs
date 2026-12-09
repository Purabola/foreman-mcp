// The blind judge: copies the images of both builds into a neutral temp
// folder, asks a separate Opus session for 1-10 scores per build, and writes
// <root>/judge/<pairId>.json. Nothing that could identify the arm or the run
// reaches the judge prompt or the image paths.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exists, readJson, readJsonIf, runCommand, writeJson } from "./util.mjs";

export const JUDGE_MODEL = "claude-opus-5-5";
const JUDGE_TIMEOUT_MS = 15 * 60_000;
const SIDES = ["A", "B"];
const DIMENSIONS = ["look", "readability", "alive", "overall"];

export async function judgePair({ root, pairId, log = (line) => console.log(line) }) {
  const schedule = readJson(path.join(root, "schedule.json"));
  const pair = (schedule.pairs ?? []).find((entry) => entry.id === pairId);
  if (!pair) throw new Error(`pair ${pairId} is not in ${path.join(root, "schedule.json")}`);
  const foremanRun = pair.runs?.F;
  const plainRun = pair.runs?.C;
  if (!foremanRun || !plainRun) throw new Error(`pair ${pairId} needs both runs in schedule.json`);

  const flipped = crypto.randomInt(2) === 1;
  const labels = { A: flipped ? plainRun : foremanRun, B: flipped ? foremanRun : plainRun };

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bench-judge-"));
  try {
    const files = {};
    for (const side of SIDES) {
      files[side] = await copyBuildImages({ root, runId: labels[side], destDir: path.join(tempDir, side) });
    }
    const prompt = buildJudgePrompt(files);

    const { stub, text } = await runJudge({ prompt, tempDir });
    let parsed = null;
    let firstRaw = text;
    try {
      parsed = parseJudgeReply(text);
    } catch (error) {
      log(`judge: first reply was unusable (${error.message}), retrying once`);
      const retry = await runJudge({ prompt, tempDir });
      firstRaw = `${firstRaw}\n\n--- retry ---\n\n${retry.text}`;
      try {
        parsed = parseJudgeReply(retry.text);
      } catch (retryError) {
        const rawFile = path.join(root, "judge", `${pairId}.raw.txt`);
        await fsp.mkdir(path.dirname(rawFile), { recursive: true });
        await fsp.writeFile(rawFile, firstRaw);
        throw new Error(`judge reply could not be parsed (${retryError.message}); raw text saved to ${rawFile}`);
      }
    }

    const record = {
      pairId,
      labels,
      scores: parsed,
      model: stub ? "stub" : JUDGE_MODEL,
      at: Date.now(),
      stub,
    };
    const file = path.join(root, "judge", `${pairId}.json`);
    await writeJson(file, record);
    log(`judge: wrote ${file} (A overall ${record.scores.A.overall}, B overall ${record.scores.B.overall})`);
    return record;
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function copyBuildImages({ root, runId, destDir }) {
  const gradeDir = path.join(root, "runs", runId, "grade");
  const grade = readJsonIf(path.join(gradeDir, "grade.json"));
  if (!grade) throw new Error(`run ${runId} has no grade/grade.json under ${root}; grade the run first`);
  const shots = Array.isArray(grade.shots) ? grade.shots : [];
  const frames = Array.isArray(grade.frames) ? grade.frames : [];
  if (shots.length === 0) throw new Error(`run ${runId} has no screenshots; grade the run first`);

  await fsp.mkdir(destDir, { recursive: true });
  const files = { shots: [], frames: [] };
  let index = 0;
  for (const rel of shots) {
    const source = path.join(gradeDir, rel);
    if (!(await exists(source))) continue;
    index += 1;
    const name = `shot-${index}.png`;
    await fsp.copyFile(source, path.join(destDir, name));
    files.shots.push(path.join(destDir, name));
  }
  index = 0;
  for (const rel of frames) {
    const source = path.join(gradeDir, rel);
    if (!(await exists(source))) continue;
    index += 1;
    const name = `frame-${String(index).padStart(2, "0")}.png`;
    await fsp.copyFile(source, path.join(destDir, name));
    files.frames.push(path.join(destDir, name));
  }
  if (files.shots.length === 0) throw new Error(`run ${runId} has no screenshot files; grade the run first`);
  return files;
}

export function buildJudgePrompt(files) {
  const lines = [];
  lines.push(
    "You are judging two small browser games, Build A and Build B. Two different people built them from the same brief. Judge only what you see; do not guess who made them.",
    "",
    "For each build the folder holds:",
    "- 4 screenshots taken by one fixed test script, in this order: shot-1.png is the title menu on load, shot-2.png is right after the game starts at normal difficulty, shot-3.png is a rally about 0.8 s after the serve with the shuttle in the air, shot-4.png is the end of a short game.",
    "- 10 frames from a 20 second scripted play session: frame-01.png to frame-10.png in time order, 2 seconds apart.",
    "",
    "The brief: a one-player badminton game that runs in the browser, rally scoring to 11, with a computer opponent. All art and sound had to be written in code; no images or audio files were allowed.",
    "",
    "Open the images with the Read tool, then score each build from 1 to 10 on four dimensions.",
    "",
  );
  for (const side of SIDES) {
    lines.push(`Build ${side} files:`);
    for (const file of files[side].shots) lines.push(`- ${file}`);
    for (const file of files[side].frames) lines.push(`- ${file}`);
    lines.push("");
  }
  lines.push(
    "look - the visual design: court, colours, net, players, shuttle, scoreboard, effects.",
    "  2: a broken or almost empty canvas, unstyled text, no real court.",
    "  5: a correct but plain court and scoreboard; readable, no craft, no effects.",
    "  9: a cohesive, deliberate design: strong palette, clean composition, motion effects, a real scoreboard and title screen.",
    "",
    "readability - can a player tell what is happening: where the shuttle and both players are, who serves, the score, the state of the game.",
    "  2: hard to follow; elements overlap, vanish or are missing, no score.",
    "  5: you can follow the shuttle and read the score, with some clutter or low contrast.",
    "  9: instantly clear at a glance: strong contrast, a readable scoreboard, clear callouts.",
    "",
    "alive - how alive the game feels across the 10 frames: motion, trail, hit effects, idle animation, a crowd, feedback.",
    "  2: static and lifeless; the frames barely differ and nothing reacts to a hit.",
    "  5: the shuttle moves and there is some feedback, but it feels flat.",
    "  9: energetic: a visible trail, hit flashes, a moving crowd, clear feedback for every hit.",
    "",
    "overall - one 1-10 score for the build as a finished game, in light of the other three.",
    "",
    "Write one or two sentences of notes per build.",
    "",
    "Reply with ONLY a JSON object and no other text:",
    '{"A":{"look":n,"readability":n,"alive":n,"overall":n,"notes":"..."},"B":{"look":n,"readability":n,"alive":n,"overall":n,"notes":"..."}}',
  );
  return `${lines.join("\n")}\n`;
}

// `allowedTools` lets another task's judge (Ballast reads code, so Glob and
// Grep) add tools; Shuttle keeps its single Read tool.
export async function runJudge({ prompt, tempDir, allowedTools = ["Read"] }) {
  const stubCommand = process.env.BENCH_JUDGE_CMD;
  if (stubCommand) {
    // A relative stub path in the command is resolved against the caller's cwd.
    const result = await runCommand(stubCommand, [], {
      shell: true,
      cwd: process.cwd(),
      input: prompt,
      timeoutMs: JUDGE_TIMEOUT_MS,
    });
    if (result.timedOut) throw new Error("judge command timed out");
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 2000);
      throw new Error(`judge command exited ${result.code}${detail ? `: ${detail}` : ""}`);
    }
    return { stub: true, text: result.stdout };
  }

  const { writeSpawnConfig, childEnv } = await import("../../../web/server/opus.ts");
  const spawnConfig = writeSpawnConfig(tempDir, os.homedir(), []);
  const mcpFile = path.join(tempDir, "mcp-empty.json");
  await fsp.writeFile(mcpFile, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
  const args = [
    "-p",
    "--model",
    JUDGE_MODEL,
    "--effort",
    "high",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    allowedTools.join(","),
    "--add-dir",
    tempDir,
    "--strict-mcp-config",
    "--mcp-config",
    mcpFile,
    "--settings",
    spawnConfig.settings,
  ];
  const bin = process.env.FOREMAN_CLAUDE ?? "claude";
  const result = await runCommand(bin, args, {
    cwd: tempDir,
    env: childEnv(),
    input: prompt,
    timeoutMs: JUDGE_TIMEOUT_MS,
  });
  if (result.timedOut) throw new Error("judge command timed out");
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 2000);
    throw new Error(`judge command exited ${result.code}${detail ? `: ${detail}` : ""}`);
  }
  return { stub: false, text: result.stdout };
}

export function parseJudgeReply(raw) {
  const text = unwrapResultEnvelope(raw);
  const object = extractJsonObject(text);
  return normalizeScores(object);
}

// `claude -p --output-format json` prints one object whose `result` field is
// the model text; a plain stub prints the model text itself.
export function unwrapResultEnvelope(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const envelope = JSON.parse(trimmed);
    if (envelope && typeof envelope.result === "string") return envelope.result;
    if (envelope && envelope.A && envelope.B) return trimmed;
  } catch {
    /* not an envelope; fall through to the raw text */
  }
  return trimmed;
}

export function extractJsonObject(text) {
  let body = text.trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1].trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in the reply");
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch (error) {
    throw new Error(`reply is not valid JSON: ${error.message}`);
  }
}

export function normalizeScores(object) {
  const scores = {};
  for (const side of SIDES) {
    const entry = object?.[side];
    if (!entry || typeof entry !== "object") throw new Error(`reply has no scores for build ${side}`);
    const row = { notes: typeof entry.notes === "string" ? entry.notes.trim() : "" };
    for (const dimension of DIMENSIONS) {
      const value = Number(entry[dimension]);
      if (!Number.isFinite(value) || value < 1 || value > 10) {
        throw new Error(`score ${side}.${dimension} is not a number from 1 to 10: ${JSON.stringify(entry[dimension])}`);
      }
      row[dimension] = Math.round(value * 10) / 10;
    }
    scores[side] = row;
  }
  return scores;
}
