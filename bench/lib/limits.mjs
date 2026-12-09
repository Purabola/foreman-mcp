// Subscription headroom before and after a run.
//
// Claude: a one-turn haiku call reads the rate_limit_event the CLI prints. The
// CLI reports utilization as a 0..1 fraction (the dashboard multiplies by 100
// to show a percent), so pct here is that times 100.
//
// OpenCode Go: the service's own usage endpoint, read with the password the
// CLI keeps in its state file. The service is never started here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseUsage } from "../../web/server/services.ts";

const PROBE_TIMEOUT_MS = 120_000;
const GO_TIMEOUT_MS = 5_000;

function isRec(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pctOf(utilization) {
  if (typeof utilization !== "number" || !Number.isFinite(utilization)) return null;
  return Math.round(utilization * 1000) / 10;
}

function windowOf(raw) {
  if (!isRec(raw)) return null;
  const pct = pctOf(raw.utilization);
  const resets = typeof raw.resetsAt === "number" ? raw.resetsAt * 1000 : null;
  if (pct === null && resets === null) return null;
  return { pct, resetsAt: resets };
}

function goWindowOf(raw) {
  if (!isRec(raw)) return null;
  const pct = typeof raw.pct === "number" ? raw.pct : null;
  const resetsAt = typeof raw.resetsAt === "number" ? raw.resetsAt : null;
  if (pct === null) return null;
  return { pct, resetsAt };
}

// A window that started over during a run: the percent fell, or the reset
// time moved (the old window ended and a new one began). The two readings then
// belong to different windows, so their difference is not what the run used.
// `before` and `after` are { pct, resetsAt } in ms, as the snapshots hold them.
export const RESET_MOVED_MS = 60_000;
export function windowReset(before, after) {
  const b = isRec(before) ? before : {};
  const a = isRec(after) ? after : {};
  if (typeof b.pct === "number" && typeof a.pct === "number" && a.pct < b.pct) return true;
  return typeof b.resetsAt === "number" && typeof a.resetsAt === "number" && a.resetsAt - b.resetsAt > RESET_MOVED_MS;
}

// ── Claude ──

export function probeClaudeLimits({ bin = "claude", settings = null, emptyMcp, cwd, env = process.env, timeoutMs = PROBE_TIMEOUT_MS }) {
  const args = [
    "-p",
    "Reply with the single word: ok",
    "--model",
    "claude-haiku-5-5",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    "1",
    "--strict-mcp-config",
    "--mcp-config",
    emptyMcp,
  ];
  if (settings) args.push("--settings", settings);

  return new Promise((resolve) => {
    let windows = null;
    let error = null;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ windows, error });
    };
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      error = `the limit probe did not answer within ${Math.round(timeoutMs / 1000)} s`;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done();
    }, timeoutMs);

    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let cut = buffer.indexOf("\n");
      while (cut >= 0) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        cut = buffer.indexOf("\n");
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRec(parsed) || parsed.type !== "rate_limit_event") continue;
        const info = isRec(parsed.rate_limit_info) ? parsed.rate_limit_info : null;
        const uni = info && isRec(info.unifiedWindows) ? info.unifiedWindows : null;
        if (!uni) continue;
        windows = { fiveHour: windowOf(uni.five_hour), sevenDay: windowOf(uni.seven_day) };
      }
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on("error", (err) => {
      error = `could not run ${bin}: ${err.message}`;
      done();
    });
    child.on("exit", (code) => {
      if (!windows && !error) {
        const tail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
        error = `${bin} printed no rate_limit_event (exit ${code}${tail ? `: ${tail}` : ""})`;
      }
      done();
    });
  });
}

// ── OpenCode Go ──

export function goStateFile(env = process.env) {
  const given = env.BENCH_OPENCODE_STATE?.trim();
  if (given) return path.resolve(given);
  const base = env.XDG_STATE_HOME?.trim()
    ? path.join(env.XDG_STATE_HOME, "opencode")
    : path.join(env.HOME || os.homedir(), ".local", "state", "opencode");
  return path.join(base, "service.json");
}

export async function probeGoLimits({ env = process.env, fetchImpl = fetch, now = Date.now(), timeoutMs = GO_TIMEOUT_MS } = {}) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(goStateFile(env), "utf8"));
  } catch {
    return { windows: null, error: "the OpenCode service state is not readable" };
  }
  if (!isRec(state)) return { windows: null, error: "the OpenCode service state is not readable" };
  const url = typeof state.url === "string" ? state.url : "";
  const password = typeof state.password === "string" ? state.password : "";
  if (!url || !password) return { windows: null, error: "the OpenCode service is not running" };

  let raw;
  try {
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const response = await fetchImpl(new URL("/api/experimental/usage/limits", url), {
      headers: { authorization: auth, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { windows: null, error: `the OpenCode service answered ${response.status}` };
    raw = await response.json();
  } catch (err) {
    return { windows: null, error: `the OpenCode usage call failed: ${String(err?.message ?? err).slice(0, 200)}` };
  }
  const usage = parseUsage(raw, now);
  if (!usage) return { windows: null, error: "the OpenCode usage answer had no go windows" };
  return {
    windows: {
      rolling: goWindowOf({ pct: usage.rolling.percent, resetsAt: usage.rolling.resetsAt }),
      weekly: goWindowOf({ pct: usage.weekly.percent, resetsAt: usage.weekly.resetsAt }),
    },
    error: null,
  };
}

// ── the snapshot written to raw/limits-before.json and limits-after.json ──

export async function readLimits({ bin, settings = null, emptyMcp, cwd, env = process.env, streamLimits = null, probe = true }) {
  const at = Date.now();
  const errors = [];
  let claude = null;
  let claudeSource = "none";
  if (probe) {
    const probed = await probeClaudeLimits({ bin, settings, emptyMcp, cwd, env });
    if (probed.windows) {
      claude = probed.windows;
      claudeSource = "probe";
    } else if (probed.error) {
      errors.push(probed.error);
    }
  }
  if (!claude && streamLimits) {
    claude = streamLimits;
    claudeSource = "stream";
  }

  const go = await probeGoLimits({ env });
  if (go.error) errors.push(go.error);

  return {
    at,
    claude,
    go: go.windows,
    source: { claude: claudeSource, go: go.windows ? "service" : "none" },
    errors,
  };
}

// One rate_limit_event, in the same shape the probe returns.
export function windowsFromEvent(event) {
  const info = isRec(event) && isRec(event.rate_limit_info) ? event.rate_limit_info : null;
  const uni = info && isRec(info.unifiedWindows) ? info.unifiedWindows : null;
  if (!uni) return null;
  return { fiveHour: windowOf(uni.five_hour), sevenDay: windowOf(uni.seven_day) };
}

// Readings at or above this are too close to the ceiling to start a run.
export const HEADROOM_PCT = 70;

// Accepts either a limits snapshot ({claude:{fiveHour}}) or the windows the
// probe returns ({fiveHour}).
export function fiveHourPct(limits) {
  const pct = limits?.claude?.fiveHour?.pct ?? limits?.fiveHour?.pct;
  return typeof pct === "number" ? pct : null;
}

export function describeReset(limits) {
  const resetsAt = limits?.claude?.fiveHour?.resetsAt ?? limits?.fiveHour?.resetsAt;
  return typeof resetsAt === "number" ? new Date(resetsAt).toLocaleString() : "unknown";
}
