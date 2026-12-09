/**
 * Daemon entry point (§4.1) and the wiring: startup order, the poll loop, the
 * clock commands, shutdown, and the command handlers that glue the server to
 * core, policy, schedule and persist. Built to `dist/daemon.js`.
 *
 * `main` is the only export: the command map of §12.3 is built inside it, so
 * every handler can close over the `core` of this run.
 */

/**
 * Parses the flags, loads the state, opens the client socket, runs the first
 * poll (§4.1 startup order), then keeps polling (real time) or waits for
 * `clock.*` commands (test clock). Resolves with the process exit code: 0 after
 * SIGTERM or SIGINT, 1 for a live socket on the path or any other fatal startup
 * error, 2 for bad flags.
 */
export async function main(argv: string[]): Promise<number> {
  throw new Error("not implemented");
}

process.exitCode = await main(process.argv.slice(2));
