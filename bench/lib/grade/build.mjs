// Builds one graded run: either a real vite build of the run workspace or a
// copy of a dist that is already built (used by tests).
import fsp from "node:fs/promises";
import path from "node:path";
import { exists, formatMs, runCommand } from "./util.mjs";

const BUILD_TIMEOUT_MS = 120_000;

export async function buildRun({ wsDir, gradeDir, dist, log = () => {} }) {
  const distDir = path.join(gradeDir, "dist");
  const logFile = path.join(gradeDir, "build.log");
  const started = Date.now();
  const errors = [];
  const lines = [];
  let buildOk = false;

  if (dist) {
    const src = path.resolve(dist);
    try {
      await fsp.cp(src, distDir, { recursive: true });
      if (!(await exists(path.join(distDir, "index.html")))) {
        throw new Error(`${src} has no index.html`);
      }
      buildOk = true;
      lines.push(`copied ${src} -> ${distDir}`);
    } catch (error) {
      errors.push(`dist copy failed: ${error.message}`);
      lines.push(`dist copy failed: ${error.message}`);
    }
  } else {
    const bin = path.join(wsDir, "node_modules", ".bin", "vite");
    const args = ["build", "--base=./", "--outDir", distDir, "--emptyOutDir"];
    lines.push(`cwd ${wsDir}`, `$ ${bin} ${args.join(" ")}`);
    if (!(await exists(bin))) {
      errors.push(`no vite at ${bin}`);
      lines.push(`no vite at ${bin}`);
    } else {
      let result;
      try {
        result = await runCommand(bin, args, { cwd: wsDir, timeoutMs: BUILD_TIMEOUT_MS });
      } catch (error) {
        errors.push(`build failed to start: ${error.message}`);
        result = null;
      }
      if (result) {
        if (result.stdout.trim()) lines.push(result.stdout.trimEnd());
        if (result.stderr.trim()) lines.push(result.stderr.trimEnd());
        lines.push(`exit ${result.code}${result.signal ? ` (signal ${result.signal})` : ""}`);
        if (result.timedOut) {
          errors.push(`build timed out after ${BUILD_TIMEOUT_MS / 1000} s`);
        } else if (result.code !== 0) {
          errors.push(`build failed with exit code ${result.code}`);
        } else if (!(await exists(path.join(distDir, "index.html")))) {
          errors.push("build produced no index.html");
        } else {
          buildOk = true;
        }
      }
    }
  }

  const buildMs = Date.now() - started;
  await fsp.mkdir(gradeDir, { recursive: true });
  await fsp.writeFile(logFile, `${lines.filter(Boolean).join("\n")}\n`);
  log(`build ${buildOk ? "ok" : "failed"} in ${formatMs(buildMs)}${errors.length ? ` (${errors[0]})` : ""}`);
  return { buildOk, buildMs, distDir, errors };
}
