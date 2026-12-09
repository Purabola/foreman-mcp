import fixture from "./fixtures/runs.json";
import type { Run } from "./types";

const DELAY_MS = 700;
const ERROR_DELAY_MS = 500;

let errorOnceSpent = false;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Loads the builder runs. Call it again to retry.
 *
 * The URL query string can force a state:
 *   ?state=loading     never settles
 *   ?state=error       always rejects
 *   ?state=error-once  rejects on the first call, then returns the fixture
 *   ?state=empty       resolves with []
 * No query: resolves with the fixture (40 runs, newest first) after 700 ms.
 */
export async function loadRuns(): Promise<Run[]> {
  const state = new URLSearchParams(window.location.search).get("state");
  if (state === "loading") {
    return new Promise<Run[]>(() => {});
  }
  if (state === "error") {
    await wait(ERROR_DELAY_MS);
    throw new Error("usage service unreachable");
  }
  if (state === "error-once" && !errorOnceSpent) {
    errorOnceSpent = true;
    await wait(ERROR_DELAY_MS);
    throw new Error("usage service unreachable");
  }
  await wait(DELAY_MS);
  if (state === "empty") return [];
  return (fixture as Run[]).map((run) => ({ ...run }));
}
