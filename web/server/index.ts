// Entry point: `node web/server/index.ts`.
//
// Listens on 127.0.0.1 (never a public interface) on PORT, default 4319.
// Also exports createServer so tests (and `foreman web`) can start the same
// server on their own port without spawning a process.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "./http.ts";

export { createServer };
export type { ServerHandle, ServerOptions } from "./http.ts";

const DEFAULT_PORT = 4319;

function portFromEnv(): number {
  const raw = process.env.PORT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid PORT "${raw}"`);
  return port;
}

async function main(): Promise<void> {
  const server = await createServer({ port: portFromEnv() });
  console.log(`foreman web server listening on ${server.url}`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// Only listen when this file is the program; importing it just gets createServer.
const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`foreman web server failed to start: ${message}`);
    process.exit(1);
  });
}
