import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { TaskQueue } from "../src/queue.js";
import { decodeSnapshot, readSnapshot } from "../src/store.js";
import { makeQueue, withTempDir } from "./helpers.js";

describe("persistence", () => {
  it("round-trips tasks through save() and load()", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "queue.json");
      const { queue } = makeQueue();
      queue.addMany([
        { id: "a", files: ["x"], payload: { value: 1 } },
        { id: "b", deps: ["a"] },
      ]);
      queue.start();
      await queue.whenIdle();
      await queue.save(path);

      const loaded = await TaskQueue.load(path, { handler: () => undefined });
      assert.deepEqual(
        loaded.list().map((t) => [t.id, t.state, t.attempts]),
        [["a", "done", 1], ["b", "done", 1]],
      );
      assert.equal(loaded.get("a")?.result, 1);
    }));

  it("restores running tasks as pending and keeps counting seq", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "queue.json");
      const { queue } = makeQueue({ handler: () => new Promise(() => {}) });
      queue.addMany([{ id: "a" }, { id: "b" }]);
      queue.start();
      await new Promise((r) => setImmediate(r));
      assert.equal(queue.get("a")?.state, "running");
      await queue.save(path);

      const loaded = await TaskQueue.load(path, { handler: () => undefined });
      assert.equal(loaded.get("a")?.state, "pending");
      assert.equal(loaded.get("a")?.attempts, 1);
      const c = loaded.add({ id: "c" });
      assert.equal(c.seq, 3);
    }));

  it("starts empty when the file does not exist", () =>
    withTempDir(async (dir) => {
      const loaded = await TaskQueue.load(join(dir, "missing.json"), { handler: () => undefined });
      assert.equal(loaded.list().length, 0);
    }));

  it("rejects malformed snapshots", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "bad.json");
      await writeFile(path, "{ not json");
      await assert.rejects(readSnapshot(path), { code: "BAD_SNAPSHOT" });
      assert.throws(() => decodeSnapshot({ version: 2, seq: 0, tasks: [] }), { code: "BAD_SNAPSHOT" });
      assert.throws(
        () => decodeSnapshot({ version: 1, seq: 1, tasks: [{ id: "a", seq: 1, state: "pending", deps: ["zz"], files: [] }] }),
        /missing task/,
      );
    }));

  it("writes pretty JSON with a trailing newline", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "q.json");
      const { queue } = makeQueue();
      queue.add({ id: "a" });
      await queue.save(path);
      const text = await readFile(path, "utf8");
      assert.ok(text.endsWith("}\n"));
      assert.equal(JSON.parse(text).tasks[0].id, "a");
    }));
});
