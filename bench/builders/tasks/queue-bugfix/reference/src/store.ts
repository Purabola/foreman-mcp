import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { type Snapshot, TASK_STATES, type TaskRecord, type TaskState, TaskqError } from "./types.js";

export const SNAPSHOT_VERSION = 1;

/**
 * Writes `data` as JSON so that readers see either the old file or the new
 * one, never a half-written file: write a temp file next to the target,
 * fsync it, then rename it over the target.
 */
let tmpCounter = 0;

export async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  const json = JSON.stringify(data, null, 2) + "\n";
  // A unique temp name per write, so two writes in flight never share a file.
  const tmp = `${path}.${process.pid}.${++tmpCounter}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    const fh = await open(tmp, "wx");
    try {
      await fh.writeFile(json, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Reads a snapshot file. Returns null if the file does not exist. */
export async function readSnapshot<P = unknown>(path: string): Promise<Snapshot<P> | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new TaskqError("BAD_SNAPSHOT", `${path} is not valid JSON: ${(err as Error).message}`);
  }
  return decodeSnapshot<P>(raw, path);
}

export function encodeSnapshot<P>(seq: number, savedAt: number, tasks: TaskRecord<P>[]): Snapshot<P> {
  return { version: SNAPSHOT_VERSION, savedAt, seq, tasks };
}

/** Validates the shape of a parsed snapshot and returns it typed. */
export function decodeSnapshot<P = unknown>(raw: unknown, source = "snapshot"): Snapshot<P> {
  const bad = (why: string): never => {
    throw new TaskqError("BAD_SNAPSHOT", `${source}: ${why}`);
  };
  if (!isObject(raw)) return bad("not an object");
  if (raw.version !== SNAPSHOT_VERSION) return bad(`unsupported version ${String(raw.version)}`);
  if (!Number.isInteger(raw.seq) || (raw.seq as number) < 0) return bad("seq must be a non-negative integer");
  if (!Array.isArray(raw.tasks)) return bad("tasks must be an array");

  const seen = new Set<string>();
  const tasks: TaskRecord<P>[] = raw.tasks.map((t: unknown, i: number) => {
    if (!isObject(t)) return bad(`tasks[${i}] is not an object`);
    if (typeof t.id !== "string" || t.id === "") return bad(`tasks[${i}].id must be a non-empty string`);
    if (seen.has(t.id)) return bad(`duplicate task id "${t.id}"`);
    seen.add(t.id);
    if (!TASK_STATES.includes(t.state as TaskState)) return bad(`task "${t.id}" has unknown state ${String(t.state)}`);
    if (!Number.isInteger(t.seq)) return bad(`task "${t.id}" has no seq`);
    if (!isStringArray(t.deps) || !isStringArray(t.files)) return bad(`task "${t.id}" has bad deps or files`);
    const priority = t.priority ?? 0;
    if (!Number.isInteger(priority)) return bad(`task "${t.id}" has a non-integer priority`);
    return {
      id: t.id,
      seq: t.seq as number,
      deps: [...t.deps],
      files: [...t.files],
      payload: t.payload as P | undefined,
      priority: priority as number,
      state: t.state as TaskState,
      attempts: Number(t.attempts ?? 0),
      maxAttempts: Number(t.maxAttempts ?? 1),
      createdAt: Number(t.createdAt ?? 0),
      updatedAt: Number(t.updatedAt ?? 0),
      nextRunAt: typeof t.nextRunAt === "number" ? t.nextRunAt : null,
      ...(t.result !== undefined ? { result: t.result } : {}),
      error: typeof t.error === "string" ? t.error : null,
    };
  });

  for (const task of tasks) {
    for (const dep of task.deps) {
      if (!seen.has(dep)) bad(`task "${task.id}" depends on missing task "${dep}"`);
    }
  }
  return { version: SNAPSHOT_VERSION, savedAt: Number(raw.savedAt ?? 0), seq: raw.seq as number, tasks };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}
