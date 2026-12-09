/**
 * Device client (§5, §6.1, §6.2, §6.3).
 *
 * The daemon is the client of the battery device: one JSON object per line, one
 * request in flight at a time, every request waiting at most 500 ms of real
 * time. All state that outlives a single call lives on `core`.
 */

import type { ControlOp, Core, ReadResult } from "./types.js";

/**
 * §6.1: opens the device connection when there is none, with a 500 ms real-time
 * timeout. Resolves true when a connection is ready. Never throws.
 */
export async function ensureConnection(core: Core): Promise<boolean> {
  throw new Error("not implemented");
}

/** Closes the device connection, if any; the next request reconnects (§6.2 timeout). */
export function closeDevice(core: Core): void {
  throw new Error("not implemented");
}

/**
 * One `read` request (§5). Connects first when needed (§6.1); classifies the
 * reply per §6.2 in table order, including §6.3 staleness against `core.now`,
 * `core.lastSeq` and `core.seqSince`; on a good reading updates `core.lastSeq`
 * and `core.seqSince` and returns it. On a timeout it also closes the device
 * connection. Lines whose id is not the in-flight request are discarded. Never
 * throws.
 */
export async function readDevice(core: Core): Promise<ReadResult> {
  throw new Error("not implemented");
}

/**
 * One control command, `charge on|off` or `adapter on|off` (§5), waiting at
 * most 500 ms for its reply. `true` when the reply was ok, `false` on any
 * failure. Never throws.
 */
export async function sendControl(
  core: Core,
  op: ControlOp,
  on: boolean,
): Promise<boolean> {
  throw new Error("not implemented");
}
