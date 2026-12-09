import { DEFAULT_RETRY, type RetryPolicy, TaskqError } from "./types.js";

/**
 * Delay before the next attempt, after `failures` failed attempts.
 *
 * failures = 1 -> baseMs, 2 -> baseMs * factor, 3 -> baseMs * factor^2, ...
 * never more than maxMs.
 */
export function backoffDelay(
  failures: number,
  policy: Pick<RetryPolicy, "baseMs" | "factor" | "maxMs"> = DEFAULT_RETRY,
): number {
  if (!Number.isInteger(failures) || failures < 1) {
    throw new RangeError(`backoffDelay: failures must be an integer >= 1, got ${failures}`);
  }
  const raw = policy.baseMs * Math.pow(policy.factor, failures - 1);
  return Math.min(raw, policy.maxMs);
}

/** Fills in defaults and rejects nonsense values. */
export function normalizeRetry(partial: Partial<RetryPolicy> = {}): RetryPolicy {
  const policy: RetryPolicy = { ...DEFAULT_RETRY, ...stripUndefined(partial) };
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new TaskqError("INVALID_SPEC", `retry.maxAttempts must be an integer >= 1, got ${policy.maxAttempts}`);
  }
  if (!Number.isFinite(policy.baseMs) || policy.baseMs < 0) {
    throw new TaskqError("INVALID_SPEC", `retry.baseMs must be >= 0, got ${policy.baseMs}`);
  }
  if (!Number.isFinite(policy.factor) || policy.factor < 1) {
    throw new TaskqError("INVALID_SPEC", `retry.factor must be >= 1, got ${policy.factor}`);
  }
  if (!(policy.maxMs >= policy.baseMs)) {
    throw new TaskqError("INVALID_SPEC", `retry.maxMs must be >= retry.baseMs, got ${policy.maxMs}`);
  }
  return policy;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}
