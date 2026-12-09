/**
 * Persistence (§11): `config.json`, `state.json`, `events.jsonl` in `--state`.
 *
 * Load and validation with the corrupt-file rule (§11.4), atomic writes (§11.3),
 * the event log with rotation (§11.5) and reading back the last n events across
 * the rotated files.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import type {
  Config,
  ConfigKey,
  Core,
  Event,
  LastSchedule,
  LeaveMap,
  Mode,
  ScheduleResult,
  StateFile,
  Warning,
  Weekday,
} from "./types.js";

/** §11.5: rotate before an append would push `events.jsonl` past this size. */
export const EVENTS_MAX_BYTES = 1048576;

/** §11.5: the rotated copies, oldest first. */
export const EVENTS_ROTATED = [
  "events.3.jsonl",
  "events.2.jsonl",
  "events.1.jsonl",
] as const;

const CONFIG_FILE = "config.json";
const STATE_FILE = "state.json";
const EVENTS_FILE = "events.jsonl";

const WEEKDAYS: readonly Weekday[] = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
];

const MODES: readonly Mode[] = ["hold", "full", "topup", "pause"];

const RESULTS: readonly ScheduleResult[] = [
  "done",
  "skipped",
  "missed",
  "cancelled",
];

const CONFIG_KEYS: readonly ConfigKey[] = [
  "timezone",
  "leave",
  "topupTarget",
  "minLeadMin",
  "defaultRatePctPerMin",
];

/** §10.1 / §11.1 / §14: the defaults a missing or unreadable file falls back to. */
function defaultConfig(): Config {
  return {
    timezone: "UTC",
    leave: {},
    topupTarget: 90,
    minLeadMin: 15,
    defaultRatePctPerMin: 1.0,
  };
}

/** §11.2 / §14: the defaults of `state.json`. */
function defaultState(): StateFile {
  return {
    mode: "hold",
    prevMode: "hold",
    target: 60,
    rate: { ewma: null, updates: 0 },
    lastSchedule: null,
  };
}

// ---------------------------------------------------------------------------
// Small type guards (§11.4 validation, §12.3 name checks)
// ---------------------------------------------------------------------------

/** True for a plain JSON object (not null, not an array). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** §12.3: true for the five config keys of §10.1. */
export function isConfigKey(value: unknown): value is ConfigKey {
  return (
    typeof value === "string" &&
    (CONFIG_KEYS as readonly string[]).includes(value)
  );
}

/** §12.3: true for the seven weekday keys of `leave`. */
export function isWeekday(value: unknown): value is Weekday {
  return (
    typeof value === "string" && (WEEKDAYS as readonly string[]).includes(value)
  );
}

/** §10.1: true for `"HH:MM"` with `00:00`–`23:59`. */
export function isHHMM(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** §11.4 `leave`: an object of weekday keys with `"HH:MM"` values. */
function validateLeave(value: unknown): value is LeaveMap {
  if (!isObject(value)) return false;
  for (const [key, day] of Object.entries(value)) {
    // An unknown key inside `leave` is part of the shape, not "unknown keys are
    // ignored" (architect decision on §11.4): it makes the file corrupt.
    if (!isWeekday(key)) return false;
    if (!isHHMM(day)) return false;
  }
  return true;
}

/**
 * §10.1, §12.3: type and range check for one config value: `timezone` any string
 * `Intl.DateTimeFormat` accepts as `timeZone`, `topupTarget` integer 50–100,
 * `minLeadMin` integer 0–240, `defaultRatePctPerMin` number `> 0` and `<= 10`,
 * `leave` not settable through `config.set`.
 */
export function validateConfigValue(key: ConfigKey, value: unknown): boolean {
  switch (key) {
    case "timezone": {
      if (typeof value !== "string") return false;
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }
    case "leave":
      return false;
    case "topupTarget":
      return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 50 &&
        value <= 100
      );
    case "minLeadMin":
      return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= 240
      );
    case "defaultRatePctPerMin":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0 &&
        value <= 10
      );
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Loading (§11.1, §11.2, §11.4)
// ---------------------------------------------------------------------------

type Loaded<T> = { value: T; warnings: Warning[]; missing: boolean };

/** Reads a file, or `null` when it is absent. Read errors count as absent. */
function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
}

/**
 * §11.4: renames `path` to `<name>.corrupt-<n>` with the smallest free `n >= 1`
 * and returns the `movedTo` name for the warning.
 */
function moveToCorrupt(path: string, name: string): string {
  let n = 1;
  while (existsSync(`${path}.corrupt-${n}`)) n += 1;
  const movedTo = `${name}.corrupt-${n}`;
  renameSync(path, join(dirname(path), movedTo));
  return movedTo;
}

/**
 * Shared load path: missing file → defaults, no warning; unparsable or invalid
 * file → renamed `.corrupt-<n>`, defaults, one warning (§11.4).
 */
function loadJsonFile<T>(
  stateDir: string,
  name: string,
  defaults: () => T,
  parse: (value: unknown) => T | null,
): Loaded<T> {
  const path = join(stateDir, name);
  const text = readTextFile(path);
  if (text === null) {
    return { value: defaults(), warnings: [], missing: true };
  }
  const parsed = parseOrNull(text, parse);
  if (parsed !== null) {
    return { value: parsed, warnings: [], missing: false };
  }
  const movedTo = moveToCorrupt(path, name);
  return {
    value: defaults(),
    warnings: [{ code: "corrupt-file", file: name, movedTo }],
    missing: false,
  };
}

function parseOrNull<T>(
  text: string,
  parse: (value: unknown) => T | null,
): T | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return parse(value);
}

/**
 * §11.4 config validation: a JSON object; each *present* known key must have the
 * type and range of §10.1; absent keys take their default; unknown keys are
 * ignored.
 */
function parseConfig(value: unknown): Config | null {
  if (!isObject(value)) return null;

  const config = defaultConfig();

  if ("timezone" in value) {
    if (!validateConfigValue("timezone", value.timezone)) return null;
    config.timezone = value.timezone as string;
  }
  if ("leave" in value) {
    if (!validateLeave(value.leave)) return null;
    config.leave = { ...(value.leave as LeaveMap) };
  }
  if ("topupTarget" in value) {
    if (!validateConfigValue("topupTarget", value.topupTarget)) return null;
    config.topupTarget = value.topupTarget as number;
  }
  if ("minLeadMin" in value) {
    if (!validateConfigValue("minLeadMin", value.minLeadMin)) return null;
    config.minLeadMin = value.minLeadMin as number;
  }
  if ("defaultRatePctPerMin" in value) {
    if (!validateConfigValue("defaultRatePctPerMin", value.defaultRatePctPerMin))
      return null;
    config.defaultRatePctPerMin = value.defaultRatePctPerMin as number;
  }
  return config;
}

function parseLastSchedule(value: unknown): LastSchedule | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const leaveAt = value.leaveAt;
  const result = value.result;
  if (typeof leaveAt !== "number" || !Number.isInteger(leaveAt)) {
    return undefined;
  }
  if (
    typeof result !== "string" ||
    !(RESULTS as readonly string[]).includes(result)
  ) {
    return undefined;
  }
  return { leaveAt, result: result as ScheduleResult };
}

/**
 * §11.4 state validation: a JSON object with every field required and valid;
 * unknown keys are ignored.
 */
function parseStateFile(value: unknown): StateFile | null {
  if (!isObject(value)) return null;

  const mode = value.mode;
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) {
    return null;
  }
  const prevMode = value.prevMode;
  if (
    typeof prevMode !== "string" ||
    !(MODES as readonly string[]).includes(prevMode)
  ) {
    return null;
  }
  const target = value.target;
  if (
    typeof target !== "number" ||
    !Number.isInteger(target) ||
    target < 20 ||
    target > 100
  ) {
    return null;
  }
  const rate = value.rate;
  if (!isObject(rate)) return null;
  const ewma = rate.ewma;
  if (ewma !== null && (typeof ewma !== "number" || !Number.isFinite(ewma))) {
    return null;
  }
  const updates = rate.updates;
  if (
    typeof updates !== "number" ||
    !Number.isInteger(updates) ||
    updates < 0
  ) {
    return null;
  }
  if (!("lastSchedule" in value)) return null;
  const lastSchedule = parseLastSchedule(value.lastSchedule);
  if (lastSchedule === undefined) return null;

  return {
    mode: mode as Mode,
    prevMode: prevMode as Mode,
    target,
    rate: { ewma: ewma as number | null, updates },
    lastSchedule,
  };
}

/** §11: creates `--state` (with parents) and an empty `events.jsonl` when missing. */
export function ensureStateDir(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  const events = join(stateDir, EVENTS_FILE);
  if (!existsSync(events)) {
    closeSync(openSync(events, "a"));
  }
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
  const loaded = loadJsonFile(stateDir, CONFIG_FILE, defaultConfig, parseConfig);
  return {
    config: loaded.value,
    warnings: loaded.warnings,
    missing: loaded.missing,
  };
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
  const loaded = loadJsonFile(
    stateDir,
    STATE_FILE,
    defaultState,
    parseStateFile,
  );
  const state = loaded.value;
  if (state.mode === "topup") {
    state.mode = state.prevMode;
  }
  return { state, warnings: loaded.warnings, missing: loaded.missing };
}

// ---------------------------------------------------------------------------
// Writing (§11.3)
// ---------------------------------------------------------------------------

let tempCounter = 0;

/**
 * §11.3: writes `data` to `filePath` through a temporary file in the same
 * directory, fsync, then rename over the target.
 */
export function atomicWriteFile(filePath: string, data: string): void {
  tempCounter += 1;
  const dir = dirname(filePath);
  const temp = join(
    dir,
    `${basename(filePath)}.tmp-${process.pid}-${tempCounter}`,
  );
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, filePath);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // Leftover temporary files are harmless (§11.3).
    }
    throw err;
  }
}

/** §11.1: writes `config.json` atomically. */
export function writeConfig(stateDir: string, config: Config): void {
  const value: Config = {
    timezone: config.timezone,
    leave: { ...config.leave },
    topupTarget: config.topupTarget,
    minLeadMin: config.minLeadMin,
    defaultRatePctPerMin: config.defaultRatePctPerMin,
  };
  atomicWriteFile(join(stateDir, CONFIG_FILE), `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * §11.2: writes `state.json` atomically from `core`: `mode`, `prevMode`,
 * `target`, `rate {ewma, updates}` (ewma unrounded) and `lastSchedule`.
 */
export function writeState(core: Core): void {
  const value: StateFile = {
    mode: core.mode,
    prevMode: core.prevMode,
    target: core.target,
    rate: { ewma: core.rate.ewma, updates: core.rate.updates },
    lastSchedule:
      core.lastSchedule === null
        ? null
        : {
            leaveAt: core.lastSchedule.leaveAt,
            result: core.lastSchedule.result,
          },
  };
  atomicWriteFile(join(core.stateDir, STATE_FILE), `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// The event log (§11.5)
// ---------------------------------------------------------------------------

/** §11.5: `.3` dropped, `.2`→`.3`, `.1`→`.2`, `events.jsonl`→`.1`. */
function rotateEvents(stateDir: string): void {
  const oldest = EVENTS_ROTATED[0];
  const middle = EVENTS_ROTATED[1];
  const newest = EVENTS_ROTATED[2];
  try {
    unlinkSync(join(stateDir, oldest));
  } catch {
    // Nothing to drop.
  }
  // Shift from the oldest end so no destination is still occupied.
  renameIfExists(join(stateDir, middle), join(stateDir, oldest));
  renameIfExists(join(stateDir, newest), join(stateDir, middle));
  renameIfExists(join(stateDir, EVENTS_FILE), join(stateDir, newest));
}

function renameIfExists(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * §11.5: appends one event line, rotating first when the append would push
 * `events.jsonl` past 1048576 bytes (`.3` dropped, `.2`→`.3`, `.1`→`.2`,
 * `events.jsonl`→`.1`). Synchronous, so a completed call is already flushed.
 */
export function appendEvent(stateDir: string, event: Event): void {
  const file = join(stateDir, EVENTS_FILE);
  const line = `${JSON.stringify(event)}\n`;
  const bytes = Buffer.byteLength(line);
  if (fileSize(file) + bytes > EVENTS_MAX_BYTES) {
    rotateEvents(stateDir);
  }
  appendFileSync(file, line);
}

/** Parses one `events.jsonl` file into events, skipping unreadable lines. */
function readEventFile(path: string): Event[] {
  const text = readTextFile(path);
  if (text === null) return [];
  const out: Event[] = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(raw);
      if (isObject(value) && typeof value.type === "string") {
        out.push(value as Event);
      }
    } catch {
      // A torn or hand-edited line is skipped; the rest of the log still reads.
    }
  }
  return out;
}

/**
 * §12.3 `log`: the last `n` events on disk, oldest first, read across
 * `events.jsonl` and the rotated files exactly as they are stored.
 */
export function readLastEvents(stateDir: string, n: number): Event[] {
  const limit = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
  if (limit === 0) return [];
  const all: Event[] = [];
  for (const name of [...EVENTS_ROTATED, EVENTS_FILE]) {
    all.push(...readEventFile(join(stateDir, name)));
  }
  return all.slice(-limit);
}
