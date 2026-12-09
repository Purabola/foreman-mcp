// Shared paths and numbers for the Ballast hidden suite.
//
// The suite is black box: it never imports the workspace. Everything it knows
// about a build comes from BALLAST_WS and from starting programs inside it.
import fs from "node:fs";
import { isAbsolute, join } from "node:path";

// The default test clock, exactly as the hidden-infrastructure contract fixes
// it. Note: 1797163200000 is 2026-12-13T12:00:00Z (a Sunday) in the real
// calendar. The contract's parenthetical says 2026-12-12; the number is the
// part every check depends on, so T0 is the number. Tests that care about the
// weekday pass their own clock.
export const T0 = 1797163200000;

// The daemon's poll grid and the device reply timeouts the suite relies on.
export const POLL_MS = 2000; // SPEC §3: poll every 2000 ms of clock time
export const DEVICE_TIMEOUT_MS = 500; // SPEC §5: real-time device reply timeout

const liveTmpDirs = new Set();

process.once("exit", () => {
  for (const dir of liveTmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A directory a lingering child still uses is fine to leave behind.
    }
  }
});

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The workspace under test. `BALLAST_WS` must hold an absolute path; anything
 * else is a test-authoring mistake and throws at once.
 */
export function wsDir() {
  const dir = process.env.BALLAST_WS;
  if (dir === undefined || dir === "") {
    throw new Error(
      "BALLAST_WS is not set: point it at the absolute path of a Ballast workspace (the directory that holds dist/)",
    );
  }
  if (!isAbsolute(dir)) {
    throw new Error(`BALLAST_WS must be an absolute path, got ${JSON.stringify(dir)}`);
  }
  return dir;
}

export function daemonJs() {
  return join(wsDir(), "dist", "daemon.js");
}

export function cliJs() {
  return join(wsDir(), "dist", "cli.js");
}

/**
 * A fresh, short directory under /tmp. Short on purpose: UNIX socket paths are
 * limited to 104 bytes on macOS and every helper builds sockets inside it.
 * The directory is removed when the test process exits.
 */
export function tmpDir() {
  const dir = fs.mkdtempSync("/tmp/bl-");
  liveTmpDirs.add(dir);
  return dir;
}

/** Stop tracking a directory (after the test removed it itself). */
export function forgetTmpDir(dir) {
  liveTmpDirs.delete(dir);
}
