// Hidden checks for the queue-bugfix task.
//
// Imported by run.mjs for the check list (no side effects on import).
// Run as a child process to execute checks:
//   node checks.mjs <file-url of dist/src/index.js> <scratch dir> <from index>
// It prints one JSON line per check: {"i":n,"id":"...","status":"passed|failed","error":null|"..."}

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const CHECK_TIMEOUT_MS = 5_000;

const tick = () => new Promise((r) => setImmediate(r));
async function ticks(n = 5) {
  for (let i = 0; i < n; i++) await tick();
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Queue on a ManualClock; payload { fail: n } fails the first n attempts. */
function makeQ(lib, options = {}) {
  const clock = new lib.ManualClock(1_000);
  const ran = [];
  const events = [];
  const queue = new lib.TaskQueue({
    clock,
    retry: { baseMs: 100, factor: 2, maxMs: 1_000 },
    handler: async (task, ctx) => {
      ran.push(task.id);
      const failures = task.payload?.fail ?? 0;
      if (ctx.attempt <= failures) throw new Error(`${task.id} failed attempt ${ctx.attempt}`);
      return task.payload?.value ?? task.id;
    },
    ...options,
  });
  queue.on("state", (e) => events.push(e));
  return { queue, clock, ran, events };
}

/** Queue whose attempts stay running until released by hand. */
function gatedQ(lib, options = {}) {
  const gates = new Map();
  const ran = [];
  const queue = new lib.TaskQueue({
    clock: new lib.ManualClock(1_000),
    handler: (task) => {
      ran.push(task.id);
      const gate = deferred();
      gates.set(task.id, gate);
      return gate.promise;
    },
    ...options,
  });
  const release = (id, err) => {
    const gate = gates.get(id);
    assert.ok(gate, `task ${id} never started`);
    gates.delete(id);
    if (err) gate.reject(err);
    else gate.resolve(id);
  };
  return { queue, gates, ran, release };
}

async function tempDir(ctx) {
  const dir = await mkdtemp(join(ctx.scratch, "q-"));
  ctx.cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

const ids = (records) => records.map((t) => t.id);

export const CHECKS = [
  // ------------------------------------------------------------- bug 1: claims leak
  {
    id: "bug1-final-failure-releases-claim",
    group: "bug1",
    title: "a task that fails for good no longer holds its files",
    async run(lib) {
      const { queue } = makeQ(lib);
      queue.add({ id: "a", files: ["src/f.ts"], payload: { fail: 9 }, maxAttempts: 1 });
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "failed");
      assert.equal(queue.claimHolder("src/f.ts"), undefined);
    },
  },
  {
    id: "bug1-waiter-runs-after-holder-fails",
    group: "bug1",
    title: "a task waiting for a file runs after the holder fails (after retries)",
    async run(lib) {
      const { queue, clock, ran } = makeQ(lib, { concurrency: 2 });
      queue.addMany([
        { id: "a", files: ["src/f.ts"], payload: { fail: 9 }, maxAttempts: 2 },
        { id: "b", files: ["./src/f.ts"], deps: [] },
      ]);
      queue.start();
      await queue.whenIdle();
      clock.advance(100);
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "failed");
      assert.equal(queue.get("b").state, "done");
      assert.ok(ran.includes("b"));
    },
  },
  {
    id: "bug1-retry-wait-frees-claim",
    group: "bug1",
    title: "files are free while the holder waits for a retry, and reacquired for the retry",
    async run(lib) {
      const { queue, clock } = makeQ(lib, { concurrency: 2 });
      queue.addMany([
        { id: "a", files: ["f.txt"], payload: { fail: 1 }, maxAttempts: 2 },
        { id: "b", files: ["f.txt"] },
      ]);
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "retry_wait");
      assert.equal(queue.claimHolder("f.txt"), undefined, "claim held during retry_wait");
      assert.equal(queue.get("b").state, "done");
      clock.advance(100);
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "done");
      assert.equal(queue.get("a").attempts, 2);
      assert.equal(queue.claimHolder("f.txt"), undefined);
    },
  },
  {
    id: "bug1-cancel-running-frees-claim",
    group: "bug1",
    title: "cancelling a running task frees its files at once; its late outcome changes nothing",
    async run(lib) {
      const { queue, release } = gatedQ(lib, { concurrency: 2 });
      queue.addMany([
        { id: "a", files: ["f.txt", "g.txt"] },
        { id: "b", files: ["g.txt"] },
      ]);
      queue.start();
      await ticks();
      assert.equal(queue.claimHolder("f.txt"), "a");
      assert.equal(queue.cancel("a"), true);
      await ticks();
      assert.equal(queue.get("b").state, "running", "b should start once a is cancelled");
      assert.equal(queue.claimHolder("g.txt"), "b");
      assert.equal(queue.claimHolder("f.txt"), undefined);
      release("a", new Error("late failure"));
      await ticks();
      assert.equal(queue.get("a").state, "cancelled");
      assert.equal(queue.claimHolder("g.txt"), "b", "late outcome of a must not touch b's claim");
      release("b");
      await queue.whenIdle();
      assert.equal(queue.get("b").state, "done");
      assert.equal(queue.claimHolder("g.txt"), undefined);
    },
  },

  // ------------------------------------------------------- bug 2: failed deps satisfied
  {
    id: "bug2-dependant-of-failed-not-run",
    group: "bug2",
    title: "a dependant of a failed task fails without running",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany([
        { id: "a", payload: { fail: 9 }, maxAttempts: 1 },
        { id: "b", deps: ["a"] },
      ]);
      queue.start();
      await queue.whenIdle();
      assert.deepEqual(ran, ["a"]);
      const b = queue.get("b");
      assert.equal(b.state, "failed");
      assert.equal(b.error, "dependency a failed");
      assert.equal(b.attempts, 0);
    },
  },
  {
    id: "bug2-cascades-transitively",
    group: "bug2",
    title: "the failure cascades down a chain and drain() resolves",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany([
        { id: "d", deps: ["c"] },
        { id: "c", deps: ["b"] },
        { id: "b", deps: ["a"] },
        { id: "a", payload: { fail: 9 }, maxAttempts: 1 },
        { id: "ok" },
      ]);
      queue.start();
      await queue.drain();
      assert.deepEqual(ran.sort(), ["a", "ok"]);
      assert.equal(queue.get("c").error, "dependency b failed");
      assert.equal(queue.get("d").error, "dependency c failed");
      assert.deepEqual(ids(queue.list({ state: "failed" })).sort(), ["a", "b", "c", "d"]);
    },
  },
  {
    id: "bug2-dependant-of-cancelled",
    group: "bug2",
    title: "a dependant of a cancelled task fails with 'dependency <id> cancelled'",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany([{ id: "a" }, { id: "b", deps: ["a"] }]);
      queue.cancel("a");
      queue.start();
      await queue.whenIdle();
      assert.deepEqual(ran, []);
      assert.equal(queue.get("b").state, "failed");
      assert.equal(queue.get("b").error, "dependency a cancelled");
    },
  },
  {
    id: "bug2-waits-through-retries-then-fails",
    group: "bug2",
    title: "a dependant waits while its dependency retries, then fails when it fails for good",
    async run(lib) {
      const { queue, clock, ran, events } = makeQ(lib);
      queue.addMany([
        { id: "a", payload: { fail: 9 }, maxAttempts: 3 },
        { id: "b", deps: ["a"] },
      ]);
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("b").state, "pending");
      clock.advance(100);
      await queue.whenIdle();
      assert.equal(queue.get("b").state, "pending");
      clock.advance(200);
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "failed");
      assert.deepEqual(ran, ["a", "a", "a"]);
      assert.equal(queue.get("b").state, "failed");
      const bEvents = events.filter((e) => e.id === "b").map((e) => `${e.from}->${e.to}`);
      assert.deepEqual(bEvents, ["null->pending", "pending->failed"]);
    },
  },
  {
    id: "bug2-added-after-dep-failed",
    group: "bug2",
    title: "a task added after its dependency already failed fails without running",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.add({ id: "a", payload: { fail: 9 }, maxAttempts: 1 });
      queue.start();
      await queue.whenIdle();
      queue.add({ id: "late", deps: ["a"] });
      await queue.whenIdle();
      assert.deepEqual(ran, ["a"]);
      assert.equal(queue.get("late").state, "failed");
      assert.equal(queue.get("late").error, "dependency a failed");
    },
  },

  // ----------------------------------------------------------- bug 3: save race
  {
    id: "bug3-overlapping-saves-resolve",
    group: "bug3",
    title: "overlapping save() calls all resolve and leave no temp files",
    async run(lib, ctx) {
      const dir = await tempDir(ctx);
      const path = join(dir, "q.json");
      const { queue } = makeQ(lib);
      const saves = [];
      for (let i = 0; i < 12; i++) {
        queue.add({ id: `t${i}`, payload: { value: "x".repeat((12 - i) * 40) } });
        saves.push(queue.save(path));
      }
      const results = await Promise.allSettled(saves);
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(rejected.length, 0, `rejected: ${rejected[0]?.reason?.message}`);
      assert.deepEqual(await readdir(dir), ["q.json"]);
    },
  },
  {
    id: "bug3-latest-snapshot-wins",
    group: "bug3",
    title: "after overlapping saves the file holds the snapshot of the latest call",
    async run(lib, ctx) {
      const dir = await tempDir(ctx);
      const path = join(dir, "q.json");
      const { queue } = makeQ(lib);
      const saves = [];
      for (let i = 0; i < 10; i++) {
        queue.add({ id: `t${i}`, payload: { value: "y".repeat((10 - i) * 60) } });
        saves.push(queue.save(path));
      }
      const expected = queue.list().map((t) => t.id);
      const results = await Promise.allSettled(saves);
      assert.ok(results.every((r) => r.status === "fulfilled"), "some save() rejected");
      const snap = await readJson(path);
      assert.deepEqual(snap.tasks.map((t) => t.id), expected);
      assert.equal(snap.seq, 10);
    },
  },
  {
    id: "bug3-autosave-burst-no-errors",
    group: "bug3",
    title: "autosave during a burst of state changes emits no error events",
    async run(lib, ctx) {
      const dir = await tempDir(ctx);
      const path = join(dir, "auto.json");
      const { queue } = makeQ(lib, { persistPath: path, concurrency: 4 });
      const errors = [];
      queue.on("error", (err) => errors.push(err));
      queue.addMany(Array.from({ length: 24 }, (_, i) => ({ id: `t${i}`, files: [`f${i % 6}`] })));
      queue.start();
      await queue.whenIdle();
      await queue.save().catch((err) => errors.push(err));
      await ticks(3);
      assert.equal(errors.length, 0, `error events: ${errors[0]?.message}`);
    },
  },
  {
    id: "bug3-autosave-final-file",
    group: "bug3",
    title: "after a burst, an explicit save() resolves and the file shows the final state",
    async run(lib, ctx) {
      const dir = await tempDir(ctx);
      const path = join(dir, "auto.json");
      const { queue, clock } = makeQ(lib, { persistPath: path, concurrency: 3 });
      queue.on("error", () => {});
      queue.addMany(Array.from({ length: 15 }, (_, i) => ({ id: `t${i}`, payload: { fail: i % 3 === 0 ? 1 : 0 } })));
      queue.start();
      await queue.whenIdle();
      clock.advance(100);
      await queue.whenIdle();
      await queue.save();
      const snap = await readJson(path);
      assert.equal(snap.tasks.length, 15);
      assert.ok(snap.tasks.every((t) => t.state === "done"), "file is stale");
      const leftovers = (await readdir(dir)).filter((f) => f !== "auto.json");
      assert.deepEqual(leftovers, []);
    },
  },

  // ------------------------------------------------------------- feature: priority
  {
    id: "feature-priority-order",
    group: "feature",
    title: "higher priority starts first; ties in creation order; list() keeps creation order",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany([
        { id: "low", priority: -1 },
        { id: "a" },
        { id: "high", priority: 5 },
        { id: "b", priority: 0 },
        { id: "mid", priority: 2 },
        { id: "mid2", priority: 2 },
      ]);
      queue.start();
      await queue.drain();
      assert.deepEqual(ran, ["high", "mid", "mid2", "a", "b", "low"]);
      assert.deepEqual(ids(queue.list()), ["low", "a", "high", "b", "mid", "mid2"]);
    },
  },
  {
    id: "feature-priority-record",
    group: "feature",
    title: "records carry priority (default 0) in add(), get() and list()",
    async run(lib) {
      const { queue } = makeQ(lib);
      const a = queue.add({ id: "a" });
      const b = queue.add({ id: "b", priority: 7 });
      assert.equal(a.priority, 0);
      assert.equal(b.priority, 7);
      assert.equal(queue.get("a").priority, 0);
      assert.equal(queue.get("b").priority, 7);
      assert.deepEqual(queue.list().map((t) => t.priority), [0, 7]);
    },
  },
  {
    id: "feature-priority-invalid",
    group: "feature",
    title: "non-integer priority is rejected with INVALID_SPEC and adds nothing",
    async run(lib) {
      const { queue } = makeQ(lib);
      for (const priority of [1.5, Number.NaN, Infinity, "3"]) {
        assert.throws(
          () => queue.addMany([{ id: "ok" }, { id: "x", priority }]),
          (err) => err instanceof lib.TaskqError && err.code === "INVALID_SPEC",
          `priority ${String(priority)}`,
        );
      }
      assert.equal(queue.list().length, 0);
    },
  },
  {
    id: "feature-priority-blocked-by-deps",
    group: "feature",
    title: "a high-priority task waiting for a dependency does not hold back others",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany([
        { id: "dep" },
        { id: "top", priority: 9, deps: ["dep"] },
        { id: "other", priority: 1 },
      ]);
      queue.start();
      await queue.drain();
      assert.deepEqual(ran, ["other", "dep", "top"]);
    },
  },
  {
    id: "feature-priority-blocked-by-claims",
    group: "feature",
    title: "a high-priority task waiting for a file does not hold back others; it starts when the file frees",
    async run(lib) {
      const { queue, release } = gatedQ(lib, { concurrency: 2 });
      queue.add({ id: "hold", files: ["f.txt"] });
      queue.start();
      await ticks();
      queue.addMany([
        { id: "x", priority: 9, files: ["f.txt"] },
        { id: "y", priority: 1 },
        { id: "z", priority: 5 },
      ]);
      await ticks();
      assert.deepEqual(ids(queue.list({ state: "running" })), ["hold", "z"]);
      release("hold");
      await ticks();
      assert.deepEqual(ids(queue.list({ state: "running" })), ["x", "z"]);
      release("z");
      release("x");
      await ticks();
      assert.equal(queue.get("y").state, "running");
    },
  },
  {
    id: "feature-priority-persisted",
    group: "feature",
    title: "priority survives save() and load() and still orders the loaded queue",
    async run(lib, ctx) {
      const dir = await tempDir(ctx);
      const path = join(dir, "q.json");
      const { queue } = makeQ(lib);
      queue.addMany([{ id: "a" }, { id: "b", priority: 3 }, { id: "c", priority: -2 }, { id: "d" }]);
      await queue.save(path);
      const snap = await readJson(path);
      assert.equal(snap.tasks.find((t) => t.id === "b").priority, 3);
      const ran = [];
      const loaded = await lib.TaskQueue.load(path, { clock: new lib.ManualClock(0), handler: (t) => void ran.push(t.id) });
      assert.equal(loaded.get("b").priority, 3);
      loaded.start();
      await loaded.drain();
      assert.deepEqual(ran, ["b", "a", "d", "c"]);
    },
  },

  // -------------------------------------------------- regression: behaviour that worked
  {
    id: "reg-basic-run",
    group: "regression",
    title: "nothing runs before start(); a task runs, stores its result; get()/list() return copies; stats()",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany([{ id: "a", payload: { value: 42 } }, { id: "b", payload: { fail: 9 }, maxAttempts: 1 }]);
      await queue.whenIdle();
      assert.deepEqual(ran, []);
      queue.start();
      await queue.whenIdle();
      const a = queue.get("a");
      assert.equal(a.state, "done");
      assert.equal(a.result, 42);
      assert.equal(a.attempts, 1);
      assert.equal(a.error, null);
      assert.equal(a.seq, 1);
      a.state = "pending";
      a.deps.push("zz");
      assert.equal(queue.get("a").state, "done");
      assert.deepEqual(queue.get("a").deps, []);
      const stats = queue.stats();
      assert.equal(stats.done, 1);
      assert.equal(stats.failed, 1);
      assert.equal(stats.total, 2);
      assert.equal(queue.get("missing"), undefined);
    },
  },
  {
    id: "reg-creation-order",
    group: "regression",
    title: "without priorities, tasks start in creation order",
    async run(lib) {
      const { queue, ran } = makeQ(lib);
      queue.addMany(["e", "d", "c", "b", "a"].map((id) => ({ id })));
      queue.add({ id: "z" });
      queue.start();
      await queue.drain();
      assert.deepEqual(ran, ["e", "d", "c", "b", "a", "z"]);
    },
  },
  {
    id: "reg-deps-success",
    group: "regression",
    title: "dependencies that succeed: diamond runs in order, out-of-order batch allowed",
    async run(lib) {
      const { queue, ran } = makeQ(lib, { concurrency: 4 });
      queue.addMany([
        { id: "d", deps: ["b", "c"] },
        { id: "b", deps: ["a"] },
        { id: "c", deps: ["a"] },
        { id: "a" },
      ]);
      queue.start();
      await queue.drain();
      assert.equal(ran[0], "a");
      assert.equal(ran[3], "d");
      assert.deepEqual(ran.slice(1, 3).sort(), ["b", "c"]);
      assert.ok(queue.list().every((t) => t.state === "done"));
    },
  },
  {
    id: "reg-concurrency-limit",
    group: "regression",
    title: "never more attempts at once than the concurrency limit, and the limit is used",
    async run(lib) {
      let active = 0;
      let peak = 0;
      const queue = new lib.TaskQueue({
        concurrency: 3,
        clock: new lib.ManualClock(0),
        handler: async () => {
          active++;
          peak = Math.max(peak, active);
          await ticks(3);
          active--;
        },
      });
      queue.addMany(Array.from({ length: 8 }, (_, i) => ({ id: `t${i}` })));
      queue.start();
      await queue.drain();
      assert.equal(peak, 3);
      assert.equal(queue.stats().done, 8);
    },
  },
  {
    id: "reg-claims-exclusive",
    group: "regression",
    title: "two running tasks never share a (normalised) file; others run in parallel; success releases",
    async run(lib) {
      const { queue, release } = gatedQ(lib, { concurrency: 3 });
      queue.addMany([
        { id: "a", files: ["src/x.ts", "src/y.ts"] },
        { id: "b", files: ["./src//x.ts"] },
        { id: "c", files: ["src\\z.ts"] },
      ]);
      queue.start();
      await ticks();
      assert.deepEqual(ids(queue.list({ state: "running" })), ["a", "c"]);
      assert.equal(queue.claimHolder("./src/x.ts"), "a");
      assert.equal(queue.claimHolder("src/z.ts"), "c");
      release("a");
      await ticks();
      assert.equal(queue.get("b").state, "running");
      assert.equal(queue.claimHolder("src/x.ts"), "b");
      assert.equal(queue.claimHolder("src/y.ts"), undefined);
      release("b");
      release("c");
      await queue.whenIdle();
      assert.equal(queue.claimHolder("src/x.ts"), undefined);
    },
  },
  {
    id: "reg-retry-timing",
    group: "regression",
    title: "retries wait backoffDelay (100, 200 ms) on the injected clock; retry events",
    async run(lib) {
      const { queue, clock, ran } = makeQ(lib);
      const retries = [];
      queue.on("retry", (e) => retries.push([e.id, e.attempt, e.delayMs]));
      queue.add({ id: "a", payload: { fail: 2 } });
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "retry_wait");
      assert.equal(queue.get("a").nextRunAt, 1_100);
      assert.equal(queue.get("a").error, "a failed attempt 1");
      clock.advance(99);
      await queue.whenIdle();
      assert.equal(ran.length, 1);
      clock.advance(1);
      await queue.whenIdle();
      assert.equal(ran.length, 2);
      clock.advance(199);
      await queue.whenIdle();
      assert.equal(ran.length, 2);
      clock.advance(1);
      await queue.whenIdle();
      const a = queue.get("a");
      assert.equal(a.state, "done");
      assert.equal(a.attempts, 3);
      assert.equal(a.nextRunAt, null);
      assert.deepEqual(retries, [["a", 1, 100], ["a", 2, 200]]);
    },
  },
  {
    id: "reg-max-attempts",
    group: "regression",
    title: "a task fails after maxAttempts with the last error; queue default maxAttempts applies",
    async run(lib) {
      const { queue, clock } = makeQ(lib, { retry: { maxAttempts: 2, baseMs: 10, factor: 2, maxMs: 1000 } });
      queue.addMany([{ id: "a", payload: { fail: 99 } }, { id: "b", payload: { fail: 99 }, maxAttempts: 1 }]);
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("b").state, "failed");
      assert.equal(queue.get("b").attempts, 1);
      clock.advance(10);
      await queue.whenIdle();
      const a = queue.get("a");
      assert.equal(a.state, "failed");
      assert.equal(a.attempts, 2);
      assert.equal(a.maxAttempts, 2);
      assert.equal(a.error, "a failed attempt 2");
      assert.equal(clock.pendingTimers(), 0);
    },
  },
  {
    id: "reg-backoff-function",
    group: "regression",
    title: "backoffDelay grows from baseMs, is capped at maxMs, rejects failures < 1",
    async run(lib) {
      const p = { baseMs: 100, factor: 3, maxMs: 2_000 };
      assert.deepEqual([1, 2, 3, 4, 5].map((n) => lib.backoffDelay(n, p)), [100, 300, 900, 2_000, 2_000]);
      assert.equal(lib.backoffDelay(1), 100);
      assert.equal(lib.backoffDelay(2), 200);
      assert.equal(lib.backoffDelay(50), 30_000);
      assert.throws(() => lib.backoffDelay(0, p), RangeError);
    },
  },
  {
    id: "reg-events",
    group: "regression",
    title: "state events in order, including retry_wait; on() returns an unsubscribe function",
    async run(lib) {
      const { queue, clock, events } = makeQ(lib);
      const seen = [];
      const off = queue.on("state", (e) => seen.push(e.to));
      queue.add({ id: "a", payload: { fail: 1 } });
      queue.start();
      await queue.whenIdle();
      clock.advance(100);
      await queue.whenIdle();
      assert.deepEqual(
        events.map((e) => `${e.from}->${e.to}`),
        ["null->pending", "pending->running", "running->retry_wait", "retry_wait->pending", "pending->running", "running->done"],
      );
      off();
      queue.add({ id: "b" });
      await queue.whenIdle();
      assert.equal(seen.length, 6);
    },
  },
  {
    id: "reg-cancel",
    group: "regression",
    title: "cancel: pending never runs, retry_wait stops retrying, running aborts its signal; false for finished/unknown",
    async run(lib) {
      const { queue, clock, ran } = makeQ(lib);
      queue.addMany([{ id: "a", payload: { fail: 5 } }, { id: "b" }, { id: "c" }]);
      assert.equal(queue.cancel("c"), true);
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("a").state, "retry_wait");
      assert.equal(queue.cancel("a"), true);
      clock.advance(10_000);
      await queue.whenIdle();
      assert.deepEqual(ran, ["a", "b"]);
      assert.equal(queue.get("a").state, "cancelled");
      assert.equal(queue.get("c").state, "cancelled");
      assert.equal(queue.cancel("b"), false);
      assert.equal(queue.cancel("nope"), false);

      let aborted = false;
      const q2 = new lib.TaskQueue({
        clock: new lib.ManualClock(0),
        handler: (_t, ctx) =>
          new Promise((resolve) => ctx.signal.addEventListener("abort", () => ((aborted = true), resolve()))),
      });
      q2.add({ id: "s" });
      q2.start();
      await ticks();
      assert.equal(q2.get("s").state, "running");
      q2.cancel("s");
      assert.equal(aborted, true);
      await q2.whenIdle();
      assert.equal(q2.get("s").state, "cancelled");
    },
  },
  {
    id: "reg-validation",
    group: "regression",
    title: "duplicate ids, unknown deps, cycles and bad specs are rejected; a bad batch adds nothing",
    async run(lib) {
      const { queue } = makeQ(lib);
      const code = (c) => (err) => err instanceof lib.TaskqError && err.code === c;
      queue.add({ id: "a" });
      assert.throws(() => queue.add({ id: "a" }), code("DUPLICATE_ID"));
      assert.throws(() => queue.add({ id: "x", deps: ["nope"] }), code("UNKNOWN_DEP"));
      assert.throws(() => queue.addMany([{ id: "p", deps: ["q"] }, { id: "q", deps: ["r"] }, { id: "r", deps: ["p"] }]), code("CYCLE"));
      assert.throws(() => queue.add({ id: "s", deps: ["s"] }), code("CYCLE"));
      assert.throws(() => queue.add({ id: "" }), code("INVALID_SPEC"));
      assert.throws(() => queue.add({ id: "m", maxAttempts: 0 }), code("INVALID_SPEC"));
      assert.throws(() => queue.addMany([{ id: "ok1" }, { id: "a" }]), code("DUPLICATE_ID"));
      assert.deepEqual(ids(queue.list()), ["a"]);
      assert.throws(() => new lib.TaskQueue({ handler: () => {}, concurrency: 0 }), code("INVALID_SPEC"));
    },
  },
  {
    id: "reg-save-load",
    group: "regression",
    title: "save()/load() round trip: format, running->pending, attempts and seq kept, missing file is empty",
    async run(lib, ctx) {
      const dir = await tempDir(ctx);
      const path = join(dir, "q.json");
      const { queue, release } = gatedQ(lib, { concurrency: 1 });
      queue.addMany([{ id: "a", files: ["x"], payload: { n: 1 } }, { id: "b", deps: ["a"] }, { id: "c" }]);
      queue.start();
      await ticks();
      release("a");
      await ticks();
      assert.equal(queue.get("b").state, "running");
      await queue.save(path);
      const text = await readFile(path, "utf8");
      assert.ok(text.endsWith("}\n"));
      const raw = JSON.parse(text);
      assert.equal(raw.version, 1);
      assert.equal(raw.seq, 3);
      const loaded = await lib.TaskQueue.load(path, { clock: new lib.ManualClock(0), handler: () => "ok" });
      assert.deepEqual(
        loaded.list().map((t) => [t.id, t.state, t.attempts]),
        [["a", "done", 1], ["b", "pending", 1], ["c", "pending", 0]],
      );
      assert.equal(loaded.get("a").result, "a");
      assert.deepEqual(loaded.get("a").payload, { n: 1 });
      assert.equal(loaded.add({ id: "d" }).seq, 4);
      loaded.start();
      await loaded.drain();
      assert.equal(loaded.get("b").attempts, 2);
      const empty = await lib.TaskQueue.load(join(dir, "missing.json"), { handler: () => {} });
      assert.equal(empty.list().length, 0);
    },
  },
  {
    id: "reg-independent-failure",
    group: "regression",
    title: "a failure does not affect unrelated tasks; dependants of successful tasks still run",
    async run(lib) {
      const { queue, ran } = makeQ(lib, { concurrency: 2 });
      queue.addMany([
        { id: "bad", payload: { fail: 9 }, maxAttempts: 1, files: ["shared"] },
        { id: "good" },
        { id: "next", deps: ["good"], files: ["other"] },
        { id: "last", deps: ["next"] },
      ]);
      queue.start();
      await queue.whenIdle();
      assert.equal(queue.get("bad").state, "failed");
      assert.deepEqual(["good", "next", "last"].map((id) => queue.get(id).state), ["done", "done", "done"]);
      assert.deepEqual(ran.filter((id) => id !== "bad"), ["good", "next", "last"]);
    },
  },
];

// ------------------------------------------------------------------ child entry

async function main() {
  const [libUrl, scratch, fromArg] = process.argv.slice(2);
  const from = Number(fromArg ?? 0);
  process.on("unhandledRejection", (err) => {
    process.stderr.write(`unhandledRejection: ${err?.stack ?? err}\n`);
  });
  process.on("warning", () => {});
  const lib = await import(libUrl);
  for (let i = from; i < CHECKS.length; i++) {
    const check = CHECKS[i];
    const ctx = { scratch, cleanup: [] };
    let status = "passed";
    let error = null;
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => check.run(lib, ctx)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${CHECK_TIMEOUT_MS} ms`)), CHECK_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      status = "failed";
      error = String(err?.message ?? err).slice(0, 600);
    } finally {
      clearTimeout(timer);
      for (const fn of ctx.cleanup) await fn().catch(() => {});
    }
    process.stdout.write(JSON.stringify({ i, id: check.id, status, error }) + "\n");
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    () => process.exit(0),
    (err) => {
      process.stderr.write(`checks crashed: ${err?.stack ?? err}\n`);
      process.exit(2);
    },
  );
}
