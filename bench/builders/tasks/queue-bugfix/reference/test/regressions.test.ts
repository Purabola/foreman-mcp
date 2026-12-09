import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { TaskQueue } from "../src/queue.js";
import { readSnapshot } from "../src/store.js";
import { type Deferred, deferred, makeQueue, withTempDir } from "./helpers.js";

const tick = () => new Promise((r) => setImmediate(r));

describe("issue 1: claims leak after failure or cancel", () => {
  it("a task waiting on a file runs after the holder fails for good", async () => {
    const { queue, ran } = makeQueue({ concurrency: 2 });
    queue.addMany([
      { id: "a", files: ["f.txt"], payload: { fail: 9 }, maxAttempts: 1 },
      { id: "b", files: ["./f.txt"] },
    ]);
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.get("a")?.state, "failed");
    assert.equal(queue.get("b")?.state, "done");
    assert.deepEqual(ran, ["a", "b"]);
  });

  it("claims are free while the holder waits for a retry", async () => {
    const { queue, clock } = makeQueue({ concurrency: 2 });
    queue.addMany([
      { id: "a", files: ["f.txt"], payload: { fail: 1 } },
      { id: "b", files: ["f.txt"] },
    ]);
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.get("a")?.state, "retry_wait");
    assert.equal(queue.get("b")?.state, "done");
    assert.equal(queue.claimHolder("f.txt"), undefined);
    clock.advance(100);
    await queue.whenIdle();
    assert.equal(queue.get("a")?.state, "done");
  });

  it("cancelling a running task frees its files at once, and its late result changes nothing", async () => {
    const gates = new Map<string, Deferred>();
    const queue = new TaskQueue({
      concurrency: 2,
      handler: async (task) => {
        const gate = deferred();
        gates.set(task.id, gate);
        await gate.promise;
      },
    });
    queue.addMany([
      { id: "a", files: ["f.txt"] },
      { id: "b", files: ["f.txt"] },
    ]);
    queue.start();
    await tick();
    assert.equal(queue.claimHolder("f.txt"), "a");
    queue.cancel("a");
    assert.equal(queue.get("b")?.state, "running");
    assert.equal(queue.claimHolder("f.txt"), "b");
    gates.get("a")!.resolve();
    await tick();
    assert.equal(queue.get("a")?.state, "cancelled");
    assert.equal(queue.claimHolder("f.txt"), "b");
    gates.get("b")!.resolve();
    await queue.whenIdle();
    assert.equal(queue.claimHolder("f.txt"), undefined);
  });
});

describe("issue 2: dependants of failed tasks", () => {
  it("a dependant of a failed task fails without running", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([
      { id: "a", payload: { fail: 9 }, maxAttempts: 1 },
      { id: "b", deps: ["a"] },
      { id: "c", deps: ["b"] },
    ]);
    queue.start();
    await queue.drain();
    assert.deepEqual(ran, ["a"]);
    assert.equal(queue.get("b")?.state, "failed");
    assert.equal(queue.get("b")?.error, "dependency a failed");
    assert.equal(queue.get("c")?.error, "dependency b failed");
    assert.equal(queue.get("b")?.attempts, 0);
  });

  it("a dependant of a cancelled task fails without running", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([{ id: "a" }, { id: "b", deps: ["a"] }]);
    queue.cancel("a");
    queue.start();
    await queue.drain();
    assert.deepEqual(ran, []);
    assert.equal(queue.get("b")?.error, "dependency a cancelled");
  });

  it("a dependant waits while its dependency retries", async () => {
    const { queue, clock, ran } = makeQueue();
    queue.addMany([
      { id: "a", payload: { fail: 1 } },
      { id: "b", deps: ["a"] },
    ]);
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.get("b")?.state, "pending");
    clock.advance(100);
    await queue.drain();
    assert.deepEqual(ran, ["a", "a", "b"]);
  });
});

describe("issue 3: concurrent saves", () => {
  it("overlapping save() calls all succeed and the file holds the latest state", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "q.json");
      const { queue } = makeQueue();
      const saves: Promise<void>[] = [];
      for (let i = 0; i < 10; i++) {
        queue.add({ id: `t${i}`, payload: { value: "x".repeat(i * 50) } });
        saves.push(queue.save(path));
      }
      await Promise.all(saves);
      const snap = await readSnapshot(path);
      assert.equal(snap?.tasks.length, 10);
      assert.deepEqual(await readdir(dir), ["q.json"], "no temp files left behind");
    }));

  it("autosave during a burst of state changes emits no errors", () =>
    withTempDir(async (dir) => {
      const path = join(dir, "auto.json");
      const { queue } = makeQueue({ persistPath: path, concurrency: 4 });
      const errors: Error[] = [];
      queue.on("error", (err) => errors.push(err));
      queue.addMany(Array.from({ length: 20 }, (_, i) => ({ id: `t${i}` })));
      queue.start();
      await queue.whenIdle();
      await queue.save();
      assert.deepEqual(errors, []);
      const snap = await readSnapshot(path);
      assert.ok(snap?.tasks.every((t) => t.state === "done"));
    }));
});
