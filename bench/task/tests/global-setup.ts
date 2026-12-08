import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// Runs once per `npm test`: build the game so the smoke test always sees the
// current source. Uses the vendored vite binary so no npx download happens.
export default function globalSetup(): void {
  const viteBin = join(projectRoot, "node_modules", ".bin", "vite");
  const result = spawnSync(viteBin, ["build"], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: "pipe",
  });

  if (result.error) {
    throw new Error(`could not run vite build: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `vite build failed (exit ${result.status})\n` +
        `--- stdout ---\n${result.stdout}\n` +
        `--- stderr ---\n${result.stderr}`,
    );
  }
}
