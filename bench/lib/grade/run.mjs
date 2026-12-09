// Grades one run: build, hidden suite, media, then grade/grade.json.
import fsp from "node:fs/promises";
import path from "node:path";
import { buildRun } from "./build.mjs";
import { runHiddenSuite } from "./hidden.mjs";
import { playSecondsFromEnv, recordMedia } from "./media.mjs";
import { formatMs, hiddenDirPath, readJsonIf, writeJson } from "./util.mjs";
import { restoreStale } from "../lock.mjs";

export async function gradeRun({ root, runId, dist, stretch, log = (line) => console.log(line) }) {
  // A killed run can leave the hidden suite locked; grading needs it back.
  restoreStale(root, log);
  const runDir = path.join(root, "runs", runId);
  const raw = readJsonIf(path.join(runDir, "raw", "run.json"));
  if (!raw) throw new Error(`run ${runId} has no raw/run.json under ${root}`);

  const gradeDir = path.join(runDir, "grade");
  await fsp.rm(gradeDir, { recursive: true, force: true });
  await fsp.mkdir(gradeDir, { recursive: true });

  const errors = [];
  const addError = (message) => {
    if (message && !errors.includes(message) && errors.length < 50) errors.push(message);
  };
  const stretchFlag = Boolean(stretch || raw.stretch);

  log(`grade run ${runId}: building${dist ? ` from ${dist}` : " with vite"}`);
  const build = await buildRun({ wsDir: path.join(runDir, "ws"), gradeDir, dist });
  build.errors.forEach(addError);
  log(`grade run ${runId}: build ${build.buildOk ? "ok" : "failed"} in ${formatMs(build.buildMs)}`);

  let hidden = null;
  let media = { shots: [], frames: [], video: null, errors: [] };
  if (build.buildOk) {
    try {
      const suite = await runHiddenSuite({
        hiddenDir: hiddenDirPath(),
        distDir: build.distDir,
        gradeDir,
        stretch: stretchFlag,
      });
      suite.errors.forEach(addError);
      hidden = suite.summary;
    } catch (error) {
      addError(`hidden suite failed: ${error.message}`);
    }

    try {
      media = await recordMedia({ distDir: build.distDir, gradeDir, playSeconds: playSecondsFromEnv() });
    } catch (error) {
      addError(`media failed: ${error.message}`);
    }
    media.errors.forEach(addError);
    log(`grade run ${runId}: media ${media.shots.length} shots, ${media.frames.length} frames, video ${media.video ?? "none"}`);
  } else {
    addError("no build, so hidden tests and media were skipped");
  }

  const grade = {
    runId,
    buildOk: build.buildOk,
    buildMs: build.buildMs,
    hidden,
    shots: media.shots,
    video: media.video,
    frames: media.frames,
    errors,
  };
  const file = path.join(gradeDir, "grade.json");
  await writeJson(file, grade);
  log(`grade run ${runId}: wrote ${file}${errors.length ? ` (${errors.length} error${errors.length === 1 ? "" : "s"})` : ""}`);
  return grade;
}
