// A node:test reporter that writes one JSON line per event to the file named
// by BALLAST_REPORT_FILE. run.mjs reads that file and builds hidden.json.
//
// Writing to a file instead of stdout keeps the report independent of test
// output, of the reporter destination flag and of truncation when the run is
// killed by the suite cap: every line is flushed as it happens.
import fs from "node:fs";
import { basename } from "node:path";

const MAX_STDERR = 8000;

function errorText(error) {
  if (!error) return null;
  if (typeof error === "string") return error;
  const bits = [];
  const message = error.message;
  if (message) bits.push(String(message));
  const cause = error.cause;
  if (typeof cause === "string") {
    if (cause !== message) bits.push(cause);
  } else if (cause && typeof cause === "object" && cause.message && cause.message !== message) {
    bits.push(String(cause.message));
  }
  const code = error.code ?? cause?.code;
  if (code && !bits.some((bit) => bit.includes(code))) bits.push(`[${code}]`);
  if (error.failureType && error.failureType !== "testCodeFailure") bits.push(`(${error.failureType})`);
  if (bits.length === 0) bits.push(String(error));
  return bits.join(": ").slice(0, 4000);
}

function isFileEvent(data) {
  if (typeof data.file !== "string" || typeof data.name !== "string") return false;
  const base = basename(data.file);
  // node reports this wrapper test with the name of the file as it was passed
  // on the command line: a bare file name or an absolute path.
  return data.name === data.file || data.name === base || data.name === `./${base}` || data.name.endsWith(`/${base}`);
}

export default async function* reporter(source) {
  const out = process.env.BALLAST_REPORT_FILE;
  const write = (record) => {
    if (!out) return;
    try {
      fs.appendFileSync(out, `${JSON.stringify(record)}\n`);
    } catch {
      // A report that cannot be written must not take the test run down.
    }
  };

  if (out) {
    try {
      fs.writeFileSync(out, "");
    } catch {
      // run.mjs reports a missing report as "every test failed".
    }
  }

  const stderrByFile = new Map();
  const addStderr = (file, text) => {
    if (typeof file !== "string" || typeof text !== "string") return;
    const current = stderrByFile.get(file) ?? "";
    stderrByFile.set(file, (current + text).slice(-MAX_STDERR));
  };

  for await (const event of source) {
    const data = event.data ?? {};
    if (event.type === "test:stderr") {
      addStderr(data.file, data.message ?? data.stderr ?? "");
      continue;
    }
    if (event.type === "test:stdout") continue;
    if (event.type === "test:summary") {
      write({ type: "test:summary", file: data.file ?? null, counts: data.counts ?? null });
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail" && event.type !== "test:start") continue;

    const file = typeof data.file === "string" ? data.file : null;
    const fileEvent = isFileEvent(data);
    let error = errorText(data.details?.error);
    if (error && fileEvent && file) {
      const stderr = stderrByFile.get(file)?.trim();
      if (stderr) error = `${error}\n--- test stderr ---\n${stderr.slice(-2000)}`;
    }
    write({
      type: event.type,
      name: typeof data.name === "string" ? data.name : null,
      file,
      fileEvent,
      skip: data.skip === true,
      todo: data.todo !== undefined && data.todo !== false,
      suite: data.details?.type === "suite",
      durationMs: Number.isFinite(data.details?.duration_ms) ? data.details.duration_ms : 0,
      error: error ?? null,
    });
  }
}
