/**
 * Persistence (§11): `config.json`, `state.json`, `events.jsonl` in `--state`.
 *
 * Load and validation with the corrupt-file rule (§11.4), atomic writes (§11.3),
 * the event log with rotation (§11.5) and reading back the last n events across
 * the rotated files.
 */

import type {
  Config,
  ConfigKey,
  Core,
  Event,
  StateFile,
  Warning,
  Weekday,
} from "./types.js";

/** §11: creates `--state` (with parents) and an empty `events.jsonl` when missing. */
export function ensureStateDir(stateDir: string): void {
  throw new Error("not implemented");
}

/**
 * §11.1, §11.4: reads `config.json`. A missing file yields the defaults of §10.1
 * and no warning, and reports `missing: true` so the daemon writes the file; a
 * file that does not parse or fails validation is renamed to the next free
 * `config.json.corrupt-<n>` and reported as a warning.
 */
export function loadConfig(stateDir: string): {
  config: Config;
  warnings: Warning[];
  missing: boolean;
} {
  throw new Error("not implemented");
}

/**
 * §11.2, §11.4: reads `state.json` with the same missing/corrupt handling
 * (`state.json.corrupt-<n>`). A loaded mode of `topup` is folded into the loaded
 * `prevMode` before it is returned (§11.2: a top-up does not survive a restart).
 */
export function loadStateFile(stateDir: string): {
  state: StateFile;
  warnings: Warning[];
  missing: boolean;
} {
  throw new Error("not implemented");
}

/**
 * §11.3: writes `data` to `filePath` through a temporary file in the same
 * directory, fsync, then rename over the target.
 */
export function atomicWriteFile(filePath: string, data: string): void {
  throw new Error("not implemented");
}

/** §11.1: writes `config.json` atomically. */
export function writeConfig(stateDir: string, config: Config): void {
  throw new Error("not implemented");
}

/**
 * §11.2: writes `state.json` atomically from `core`: `mode`, `prevMode`,
 * `target`, `rate {ewma, updates}` (ewma unrounded) and `lastSchedule`.
 */
export function writeState(core: Core): void {
  throw new Error("not implemented");
}

/**
 * §11.5: appends one event line, rotating first when the append would push
 * `events.jsonl` past 1048576 bytes (`.3` dropped, `.2`→`.3`, `.1`→`.2`,
 * `events.jsonl`→`.1`). Synchronous, so a completed call is already flushed.
 */
export function appendEvent(stateDir: string, event: Event): void {
  throw new Error("not implemented");
}

/**
 * §12.3 `log`: the last `n` events on disk, oldest first, read across
 * `events.jsonl` and the rotated files exactly as they are stored.
 */
export function readLastEvents(stateDir: string, n: number): Event[] {
  throw new Error("not implemented");
}

/** §12.3: true for the five config keys of §10.1. */
export function isConfigKey(value: unknown): value is ConfigKey {
  throw new Error("not implemented");
}

/** §12.3: true for the seven weekday keys of `leave`. */
export function isWeekday(value: unknown): value is Weekday {
  throw new Error("not implemented");
}

/** §10.1: true for `"HH:MM"` with `00:00`–`23:59`. */
export function isHHMM(value: unknown): value is string {
  throw new Error("not implemented");
}

/**
 * §10.1, §12.3: type and range check for one config value: `timezone` any string
 * `Intl.DateTimeFormat` accepts as `timeZone`, `topupTarget` integer 50–100,
 * `minLeadMin` integer 0–240, `defaultRatePctPerMin` number `> 0` and `<= 10`,
 * `leave` not settable through `config.set`.
 */
export function validateConfigValue(key: ConfigKey, value: unknown): boolean {
  throw new Error("not implemented");
}
