import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { TaskQueue } from "../src/queue.js";
import { makeQueue, withTempDir } from "./helpers.js";

describe("priority", () => {
  it("defaults to 0", () => {
    const { queue } = makeQueue();
    assert.equal(queue.add({ id: "a" }).priority, 0);
    assert.equal(queue.add({ id: "b", priority: -3 }).priority, -3);
  });

  it("starts higher priority first, ties in creation order", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([
      { id: "low", priority: -1 },
      { id: "a" },
      { id: "high", priority: 5 },
      { id: "b" },
      { id: "mid", priority: 2 },
    ]);
    queue.start();
    await queue.drain();
    assert.deepEqual(ran, ["high", "mid", "a", "b", "low"]);
    assert.deepEqual(queue.list().map((t) => t.id), ["low", "a", "high", "b", "mid"], "list() keeps creation order");
  });

  it("a blocked high-priority task does not hold back others", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([
      { id: "dep" , priority: 0 },
      { id: "top", priority: 9, deps: ["dep"] },
      { id: "other", priority: 1 },
    ]);
    queue.start();
    await queue.drain();
    assert.deepEqual(ran, ["other", "dep", "top"]);
  });

  it("rejects non-integer priorities", () => {
    const { queue } = makeQueue();
    for (const priority of [1.5, Number.NaN, Infinity, "3" as unknown as number]) {
      assert.throws(() => queue.add({ id: "x", priority }), { code: "INVALID_SPEC" });
    }
    assert.equal(queue.list().length, 0);
  });

  it("survives save() and load()", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "q.json");
      const { queue } = makeQueue();
      queue.addMany([{ id: "a" }, { id: "b", priority: 3 }]);
      await queue.save(path);
      const ran: string[] = [];
      const loaded = await TaskQueue.load(path, { handler: (t) => void ran.push(t.id) });
      assert.equal(loaded.get("b")?.priority, 3);
      loaded.start();
      await loaded.drain();
      assert.deepEqual(ran, ["b", "a"]);
    }));
});
