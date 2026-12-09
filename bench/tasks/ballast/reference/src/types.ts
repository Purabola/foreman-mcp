/**
 * Shared types for the Ballast daemon.
 *
 * Every type that crosses a module boundary lives here, so that no module has to
 * import a type from another module. Section references (§n) point at SPEC.md.
 */

// ---------------------------------------------------------------------------
// Modes and phases (§8.1, §8.2)
// ---------------------------------------------------------------------------

/** §8.1. `topup` is entered by the schedule only. */
export type Mode = "hold" | "full" | "topup" | "pause";

/** §12.3 `mode`: the three modes a client may ask for. `topup` is E_STATE. */
export type ClientMode = "hold" | "full" | "pause";

/** §8.2. Exactly these eight strings. */
export type Phase =
  | "charging"
  | "holding"
  | "sailing"
  | "on-battery"
  | "paused"
  | "heat-hold"
  | "device-error"
  | "starting";

/** §8.6. The action remembered from the previous band evaluation. */
export type BandAction = "sail" | "charge" | "hold" | "none";

// ---------------------------------------------------------------------------
// Device protocol (§5) and bad readings (§6.2)
// ---------------------------------------------------------------------------

/** §6.2. The first matching condition names the reason, in the table's order. */
export type BadReason =
  | "connect"
  | "timeout"
  | "parse"
  | "reply"
  | "field"
  | "stale";

/** §5. The fields of a good `read` reply. The policy uses `level`, never `raw`. */
export type Reading = {
  seq: number;
  level: number;
  raw: number;
  plugged: boolean;
  charging: boolean;
  adapter: boolean;
  tempC: number;
  adapterW: number;
  currentMa: number;
};

/** The outcome of one `read` attempt: a good reading or the §6.2 reason it is bad. */
export type ReadResult =
  | { ok: true; reading: Reading }
  | { ok: false; reason: BadReason };

/** The two device control ops (§5, §8.2). */
export type ControlOp = "charge" | "adapter";

/**
 * Sends one control command to the device and waits for its reply.
 * Resolves `true` when the reply was ok, `false` on any failure. Never throws.
 * Every module that wants a command sent takes this as a parameter instead of
 * importing the device client.
 */
export type ControlSender = (
  core: Core,
  op: ControlOp,
  on: boolean,
) => Promise<boolean>;

// ---------------------------------------------------------------------------
// Config (§10.1) and state.json (§11.2)
// ---------------------------------------------------------------------------

/** §10.1. The seven weekday keys of `leave`. */
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

/** §10.1. `leave` holds only the days that are set; a value is `"HH:MM"`. */
export type LeaveMap = Partial<Record<Weekday, string>>;

/** A local calendar date in some IANA zone (§10.2). `month` is 1-12. */
export type LocalDate = { year: number; month: number; day: number };

/** §11.2 `lastSchedule.result`. */
export type ScheduleResult = "done" | "skipped" | "missed" | "cancelled";

/** §11.2. `null` when no leave instant has been handled in this install. */
export type LastSchedule = { leaveAt: number; result: ScheduleResult } | null;

/** §10.1. The whole config, as stored in `config.json` (§11.1). */
export type Config = {
  timezone: string;
  leave: LeaveMap;
  topupTarget: number;
  minLeadMin: number;
  defaultRatePctPerMin: number;
};

/** The config keys of §10.1. `leave` is set through `schedule.set`, not `config.set`. */
export type ConfigKey =
  | "timezone"
  | "leave"
  | "topupTarget"
  | "minLeadMin"
  | "defaultRatePctPerMin";

/** §9 / §11.2. The persisted half of the charge-rate estimate. */
export type RateState = { ewma: number | null; updates: number };

/** §11.2. The whole of `state.json`. */
export type StateFile = {
  mode: Mode;
  prevMode: Mode;
  target: number;
  rate: RateState;
  lastSchedule: LastSchedule;
};

// ---------------------------------------------------------------------------
// Event log (§11.5) and pushed events (§12.4)
// ---------------------------------------------------------------------------

/** §10.5. Why a top-up ended. */
export type TopupEndReason = "leave" | "unplug" | "cancelled";

/**
 * §11.5. One event without its timestamp. `emit` stamps `t` once, so the log
 * line and the pushed event carry the same time.
 */
export type EventBody =
  | { type: "mode"; mode: Mode; prev: Mode }
  | { type: "phase"; phase: Phase; prev: Phase }
  | { type: "topup-start"; leaveAt: number; startAt: number }
  | { type: "topup-end"; leaveAt: number; reason: TopupEndReason }
  | { type: "skipped"; leaveAt: number }
  | { type: "missed"; leaveAt: number }
  | { type: "device-error"; reason: BadReason }
  | { type: "device-ok" }
  | { type: "config"; key: string; value: string | number | boolean | null }
  | { type: "warning"; code: "corrupt-file"; file: string };

/** §11.5. One line of `events.jsonl`. */
export type Event = EventBody & { t: number };

/** §11.4. One entry of `status.warnings`. */
export type Warning = { code: "corrupt-file"; file: string; movedTo: string };

// ---------------------------------------------------------------------------
// Client protocol (§12)
// ---------------------------------------------------------------------------

/** §12.2. */
export type ErrorCode =
  | "E_PARSE"
  | "E_UNKNOWN_CMD"
  | "E_BAD_ARGS"
  | "E_TOO_LARGE"
  | "E_VERSION"
  | "E_STATE";

/** §12.1. A parsed request line, after the server's framing checks. */
export type ClientRequest = {
  id: unknown;
  cmd: string;
  args: Record<string, unknown>;
};

/** §12.1. The `error` object of a failed reply. */
export type ClientError = {
  code: ErrorCode;
  message: string;
  /** §12.1: present on E_BAD_ARGS; names the argument at fault. */
  field?: string;
};

/** §12.1. One reply line. */
export type ClientReply =
  | { id: unknown; ok: true; result: unknown }
  | { id: unknown; ok: false; error: ClientError };

/** What a command handler returns; the server adds the `id` and the framing. */
export type CommandOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: ClientError };

/**
 * §12.3 `subscribe`: what a handler may do with the connection it serves.
 */
export type CommandContext = {
  /** Marks this connection as subscribed. Calling it twice changes nothing. */
  subscribe(): void;
};

/** One command handler, dispatched by server.ts (§12.3, wired in daemon.ts). */
export type CommandHandler = (
  request: ClientRequest,
  context: CommandContext,
) => CommandOutcome | Promise<CommandOutcome>;

/** The `cmd` → handler table that daemon.ts hands to server.ts. */
export type CommandMap = Record<string, CommandHandler>;

/**
 * Runs one policy pass right after a change made outside a policy pass (§8.5),
 * when the daemon is allowed to: not in `device-error`, with a good reading.
 * The daemon supplies it; policy.ts and schedule.ts call it.
 */
export type RunPolicy = () => Promise<void>;

/** §10.2 / §12.3. `status.next` and `schedule.get.next`. */
export type NextInfo = { leaveAt: number; startAt: number; target: number };

/** §12.3 `status` result, field for field. */
export type StatusResult = {
  mode: Mode;
  phase: Phase;
  target: number;
  level: number | null;
  plugged: boolean | null;
  tempC: number | null;
  next: NextInfo | null;
  warnings: Warning[];
  device: { ok: boolean; failures: number; lastOkAt: number | null };
};

// ---------------------------------------------------------------------------
// The daemon's shared state
// ---------------------------------------------------------------------------

/** §10.5. The top-up that is running, or `null`. */
export type TopupInfo = {
  leaveAt: number;
  startAt: number;
  /** §10.5 "level tracking": `level >= topupTarget` was seen during this top-up. */
  reachedTarget: boolean;
};

/** §7 / §7.1. The device-error and backoff state; `null` when the daemon is not in device-error. */
export type DeviceErrorState = {
  /**
   * §7.1: the backoff anchor. Normally E, the clock time at which the daemon
   * entered `device-error`. A `clock.jump` during the error moves it to the
   * landing time, and the schedule restarts from there (§3.2).
   */
  anchorAt: number;
  /** §7.1: how many attempts of the current schedule have failed so far (0 right after entering or anchoring). */
  attempt: number;
  /** §7.1: clock time of the next backoff attempt. */
  nextAttemptAt: number;
  /** §7: the fail-safe `charge on` that still has to be delivered. */
  pendingCharge: boolean;
  /** §7: the fail-safe `adapter on` that still has to be delivered. */
  pendingAdapter: boolean;
};

/**
 * The single mutable state object of the daemon, shared by every module.
 * Fields are grouped by the section that owns their meaning.
 */
export type Core = {
  // Process (§4.1).
  socketPath: string;
  stateDir: string;
  devicePath: string;

  // Clock (§3).
  /** Current clock value, epoch ms. */
  now: number;
  /** Clock value at startup; the origin of the poll grid (§3). */
  start: number;
  /** True when started with `--test-clock`; then only clock.* commands move time. */
  testClock: boolean;

  // Config (§10.1).
  config: Config;

  // Persisted state (§11.2), mirrored from state.json at startup.
  mode: Mode;
  prevMode: Mode;
  /** Hold target, integer 20-100 (§8.1). */
  target: number;
  lastSchedule: LastSchedule;

  // Policy (§8).
  phase: Phase;
  /** §8.6 band memory; `none` at startup and after a restart. */
  band: BandAction;
  /** §8.3 step 5 heat guard flag. */
  heated: boolean;
  /** §8.7 "reached 100" flag. */
  reached100: boolean;
  /** §10.5 the running top-up, or null. */
  topup: TopupInfo | null;

  // Charge rate (§9).
  rate: RateState & {
    /** §9 mark; `null` while the mark is cleared (the phase is not `charging`). */
    markTime: number | null;
    markLevel: number | null;
  };

  // Latest device reading (§5, §6).
  /** The latest *good* reading, or null before the first one. */
  reading: Reading | null;
  /** §6.3 seq of the latest good reading. */
  lastSeq: number | null;
  /** §6.3 clock time at which `lastSeq` was first seen in a good reading. */
  seqSince: number | null;
  /** §6.4 consecutive bad readings. */
  failures: number;
  /** §12.3: the most recent read attempt produced a good reading. */
  deviceOk: boolean;
  /** §12.3: clock time of the latest good reading, or null. */
  lastOkAt: number | null;

  // Device-error and backoff (§7).
  error: DeviceErrorState | null;

  // Schedule (§10).
  /** §10.3 handled leave instants; seeded with `lastSchedule.leaveAt`. */
  handled: Set<number>;

  // §11.4 corrupt-file warnings, for the daemon's lifetime.
  warnings: Warning[];

  /**
   * Logs one event to `events.jsonl` and pushes it to subscribers, stamped
   * with `t = core.now`. Installed by the daemon before anything else runs.
   */
  emit: (body: EventBody) => void;
};

// ---------------------------------------------------------------------------
// Small helpers shared by every module
// ---------------------------------------------------------------------------

/** A successful command outcome. */
export function ok(result: unknown): CommandOutcome {
  return { ok: true, result };
}

/** A failed command outcome; `field` is for E_BAD_ARGS (§12.1). */
export function fail(
  code: ErrorCode,
  message: string,
  field?: string,
): CommandOutcome {
  return {
    ok: false,
    error: field === undefined ? { code, message } : { code, message, field },
  };
}
