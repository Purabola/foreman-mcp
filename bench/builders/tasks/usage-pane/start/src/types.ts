export type RunStatus = "done" | "failed" | "stopped";

/** One builder run, as the usage service returns it. */
export interface Run {
  id: string;
  /** Task title shown to the user. */
  task: string;
  /** Model id, for example "deepseek/deepseek-flash". */
  model: string;
  route: string;
  status: RunStatus;
  /** ISO 8601 timestamp in UTC, always ending in "Z". */
  startedAt: string;
  /** Wall-clock minutes the run took. Has up to 2 decimals. */
  minutes: number;
  tokensIn: number;
  tokensOut: number;
  /** Cost in US dollars. Has up to 3 decimals. */
  costUsd: number;
}
