import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClaimTable, normalizeClaimPath } from "../src/claims.js";
import { TaskQueue } from "../src/queue.js";
import { type Deferred, deferred, makeQueue } from "./helpers.js";

describe("normalizeClaimPath", () => {
  it("canonicalises equivalent spellings", () => {
    assert.equal(normalizeClaimPath("./src/a.ts"), "src/a.ts");
    assert.equal(normalizeClaimPath("src//a.ts"), "src/a.ts");
    assert.equal(normalizeClaimPath("src\\a.ts"), "src/a.ts");
    assert.equal(normalizeClaimPath("src/lib/../a.ts"), "src/a.ts");
    assert.equal(normalizeClaimPath("docs/"), "docs");
  });

  it("rejects empty paths", () => {
    assert.throws(() => normalizeClaimPath(""));
    assert.throws(() => normalizeClaimPath("./"));
  });
});

describe("ClaimTable", () => {
  it("acquires all files or none", () => {
    const table = new ClaimTable();
    assert.equal(table.tryAcquire("a", ["x", "y"]), true);
    assert.equal(table.tryAcquire("b", ["z", "y"]), false);
    assert.equal(table.holder("z"), undefined, "nothing acquired on conflict");
    assert.deepEqual(table.conflicts("b", ["z", "y"]), ["y"]);
  });

  it("lets a task re-acquire its own files", () => {
    const table = new ClaimTable();
    table.tryAcquire("a", ["x"]);
    assert.equal(table.tryAcquire("a", ["x"]), true);
    assert.equal(table.size, 1);
  });

  it("releases only the task's own files", () => {
    const table = new ClaimTable();
    table.tryAcquire("a", ["x"]);
    table.tryAcquire("b", ["y"]);
    assert.deepEqual(table.release("a"), ["x"]);
    assert.equal(table.holder("x"), undefined);
    assert.equal(table.holder("y"), "b");
    assert.deepEqual(table.release("a"), []);
  });
});

describe("claims in the queue", () => {
  it("never runs two tasks that claim the same file at once", async () => {
    const gates = new Map<string, Deferred>();
    const queue = new TaskQueue({
      concurrency: 3,
      handler: async (task) => {
        const gate = deferred();
        gates.set(task.id, gate);
        await gate.promise;
      },
    });
    queue.addMany([
      { id: "a", files: ["src/x.ts"] },
      { id: "b", files: ["./src/x.ts"] },
      { id: "c", files: ["src/y.ts"] },
    ]);
    queue.start();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(queue.list({ state: "running" }).map((t) => t.id), ["a", "c"]);
    assert.equal(queue.claimHolder("src/x.ts"), "a");

    gates.get("a")!.resolve();
    await new Promise((r) => setImmediate(r));
    assert.equal(queue.get("b")?.state, "running");
    assert.equal(queue.claimHolder("src/x.ts"), "b");
  });

  it("releases claims when a task succeeds", async () => {
    const { queue } = makeQueue();
    queue.add({ id: "a", files: ["f.txt"] });
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.claimHolder("f.txt"), undefined);
  });

  it("releases claims when a task fails", async () => {
    const { queue } = makeQueue();
    queue.add({ id: "a", files: ["f.txt"], payload: { fail: 1 }, maxAttempts: 1 });
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.get("a")?.state, "failed");
    assert.equal(queue.claimHolder("f.txt"), undefined);
  });
});
