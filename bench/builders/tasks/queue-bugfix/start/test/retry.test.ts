import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { backoffDelay, normalizeRetry } from "../src/backoff.js";
import { makeQueue } from "./helpers.js";

describe("backoffDelay", () => {
  const policy = { baseMs: 100, factor: 2, maxMs: 1_000 };

  it("grows exponentially from baseMs", () => {
    assert.deepEqual([1, 2, 3, 4].map((n) => backoffDelay(n, policy)), [100, 200, 400, 800]);
  });

  it("is capped at maxMs", () => {
    assert.equal(backoffDelay(5, policy), 1_000);
    assert.equal(backoffDelay(30, policy), 1_000);
  });

  it("rejects attempts below 1", () => {
    assert.throws(() => backoffDelay(0, policy), RangeError);
  });
});

describe("normalizeRetry", () => {
  it("fills in defaults", () => {
    assert.deepEqual(normalizeRetry({ baseMs: 50 }), { maxAttempts: 3, baseMs: 50, factor: 2, maxMs: 30_000 });
  });

  it("rejects bad values", () => {
    assert.throws(() => normalizeRetry({ maxAttempts: 0 }));
    assert.throws(() => normalizeRetry({ factor: 0.5 }));
    assert.throws(() => normalizeRetry({ baseMs: 500, maxMs: 100 }));
  });
});

describe("retries in the queue", () => {
  it("retries a failed attempt after the backoff delay", async () => {
    const { queue, clock, ran } = makeQueue();
    const retries: number[] = [];
    queue.on("retry", (e) => retries.push(e.delayMs));
    queue.add({ id: "a", payload: { fail: 2 } });
    queue.start();
    await queue.whenIdle();
    assert.equal(queue.get("a")?.state, "retry_wait");
    assert.equal(queue.get("a")?.nextRunAt, 1_100);

    clock.advance(99);
    await queue.whenIdle();
    assert.deepEqual(ran, ["a"], "not yet");

    clock.advance(1);
    await queue.whenIdle();
    assert.deepEqual(ran, ["a", "a"]);

    clock.advance(200);
    await queue.whenIdle();
    const a = queue.get("a")!;
    assert.equal(a.state, "done");
    assert.equal(a.attempts, 3);
    assert.deepEqual(retries, [100, 200]);
  });

  it("fails a task after maxAttempts with the last error", async () => {
    const { queue, clock } = makeQueue();
    queue.add({ id: "a", payload: { fail: 99 }, maxAttempts: 2 });
    queue.start();
    await queue.whenIdle();
    clock.advance(100);
    await queue.whenIdle();
    const a = queue.get("a")!;
    assert.equal(a.state, "failed");
    assert.equal(a.attempts, 2);
    assert.equal(a.error, "a failed attempt 2");
  });

  it("cancelling during retry_wait stops further attempts", async () => {
    const { queue, clock, ran } = makeQueue();
    queue.add({ id: "a", payload: { fail: 5 } });
    queue.start();
    await queue.whenIdle();
    queue.cancel("a");
    clock.advance(10_000);
    await queue.whenIdle();
    assert.deepEqual(ran, ["a"]);
    assert.equal(queue.get("a")?.state, "cancelled");
  });
});
