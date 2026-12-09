import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TaskQueue } from "../src/queue.js";
import { TaskqError } from "../src/types.js";
import { type Deferred, deferred, makeQueue } from "./helpers.js";

describe("TaskQueue basics", () => {
  it("does nothing until start()", async () => {
    const { queue, ran } = makeQueue();
    queue.add({ id: "a" });
    await queue.whenIdle();
    assert.deepEqual(ran, []);
    assert.equal(queue.get("a")?.state, "pending");
  });

  it("runs a task and stores its result", async () => {
    const { queue } = makeQueue();
    queue.add({ id: "a", payload: { value: 42 } });
    queue.start();
    await queue.whenIdle();
    const a = queue.get("a")!;
    assert.equal(a.state, "done");
    assert.equal(a.result, 42);
    assert.equal(a.attempts, 1);
    assert.equal(a.error, null);
  });

  it("runs tasks in creation order with concurrency 1", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([{ id: "a" }, { id: "b" }, { id: "c" }]);
    queue.start();
    await queue.drain();
    assert.deepEqual(ran, ["a", "b", "c"]);
  });

  it("never runs more tasks than the concurrency limit", async () => {
    let active = 0;
    let peak = 0;
    const gates = new Map<string, Deferred>();
    const queue = new TaskQueue({
      concurrency: 2,
      handler: async (task) => {
        active++;
        peak = Math.max(peak, active);
        const gate = deferred();
        gates.set(task.id, gate);
        await gate.promise;
        active--;
      },
    });
    queue.addMany(["a", "b", "c", "d", "e"].map((id) => ({ id })));
    queue.start();
    while (queue.stats().done < 5) {
      await new Promise((r) => setImmediate(r));
      for (const [id, gate] of gates) {
        gates.delete(id);
        gate.resolve();
      }
    }
    assert.equal(peak, 2);
  });

  it("emits state events in order", async () => {
    const { queue, events } = makeQueue();
    queue.add({ id: "a" });
    queue.start();
    await queue.whenIdle();
    assert.deepEqual(
      events.map((e) => `${e.from}->${e.to}`),
      ["null->pending", "pending->running", "running->done"],
    );
  });

  it("returns copies from get() and list()", () => {
    const { queue } = makeQueue();
    queue.add({ id: "a", deps: [] });
    const copy = queue.get("a")!;
    copy.state = "done";
    copy.deps.push("zzz");
    assert.equal(queue.get("a")?.state, "pending");
    assert.deepEqual(queue.get("a")?.deps, []);
  });

  it("filters list() by state and counts stats()", async () => {
    const { queue } = makeQueue();
    queue.addMany([{ id: "a" }, { id: "b", payload: { fail: 9 }, maxAttempts: 1 }, { id: "c" }]);
    queue.start();
    await queue.whenIdle();
    assert.deepEqual(queue.list({ state: "done" }).map((t) => t.id), ["a", "c"]);
    assert.deepEqual(queue.list({ state: ["failed"] }).map((t) => t.id), ["b"]);
    const stats = queue.stats();
    assert.equal(stats.done, 2);
    assert.equal(stats.failed, 1);
    assert.equal(stats.total, 3);
  });

  it("rejects invalid specs", () => {
    const { queue } = makeQueue();
    assert.throws(() => queue.add({ id: "" }), TaskqError);
    assert.throws(() => queue.add({ id: "a", maxAttempts: 0 }), /maxAttempts/);
    queue.add({ id: "a" });
    assert.throws(() => queue.add({ id: "a" }), { code: "DUPLICATE_ID" });
  });
});

describe("dependencies", () => {
  it("runs a task after its dependencies succeed", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([
      { id: "c", deps: ["a", "b"] },
      { id: "a" },
      { id: "b", deps: ["a"] },
    ]);
    queue.start();
    await queue.drain();
    assert.deepEqual(ran, ["a", "b", "c"]);
  });

  it("rejects unknown dependencies and cycles", () => {
    const { queue } = makeQueue();
    assert.throws(() => queue.add({ id: "x", deps: ["nope"] }), { code: "UNKNOWN_DEP" });
    assert.throws(
      () => queue.addMany([{ id: "p", deps: ["q"] }, { id: "q", deps: ["p"] }]),
      { code: "CYCLE" },
    );
    assert.throws(() => queue.add({ id: "s", deps: ["s"] }), { code: "CYCLE" });
    assert.equal(queue.list().length, 0, "a rejected batch adds nothing");
  });
});

describe("cancel", () => {
  it("cancels a pending task so it never runs", async () => {
    const { queue, ran } = makeQueue();
    queue.addMany([{ id: "a" }, { id: "b" }]);
    assert.equal(queue.cancel("b"), true);
    queue.start();
    await queue.whenIdle();
    assert.deepEqual(ran, ["a"]);
    assert.equal(queue.get("b")?.state, "cancelled");
  });

  it("returns false for unknown or finished tasks", async () => {
    const { queue } = makeQueue();
    queue.add({ id: "a" });
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.cancel("a"), false);
    assert.equal(queue.cancel("missing"), false);
  });

  it("aborts the signal of a running attempt", async () => {
    const gate = deferred();
    let aborted = false;
    const queue = new TaskQueue({
      handler: async (_task, ctx) => {
        ctx.signal.addEventListener("abort", () => (aborted = true));
        await gate.promise;
      },
    });
    queue.add({ id: "a" });
    queue.start();
    await new Promise((r) => setImmediate(r));
    assert.equal(queue.get("a")?.state, "running");
    queue.cancel("a");
    assert.equal(aborted, true);
    gate.resolve();
    await queue.whenIdle();
    assert.equal(queue.get("a")?.state, "cancelled");
  });
});
