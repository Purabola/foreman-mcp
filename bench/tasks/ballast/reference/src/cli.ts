/**
 * `ballast` CLI (§4.2, §13): a one-shot client that sends one command and prints
 * the result. Built to `dist/cli.js`.
 */

/**
 * Runs one CLI invocation with `argv` = `process.argv.slice(2)` and resolves
 * with the exit code: 0 success, 2 bad usage (printed to stderr), 3 cannot
 * connect (short message on stderr), 4 the daemon replied with an error (its
 * `message` on stderr, nothing on stdout).
 *
 * `--socket <path>` (default `/tmp/ballast.sock`) and `--json` may appear
 * anywhere and are taken out before the command is read. With `--json`, print
 * exactly `JSON.stringify(result)` on one stdout line.
 */
export async function main(argv: string[]): Promise<number> {
  throw new Error("not implemented");
}

process.exitCode = await main(process.argv.slice(2));
