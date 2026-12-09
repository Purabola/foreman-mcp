# taskq: fix three reported bugs and add task priorities

## Context

`taskq` is a small TypeScript library (Node 26, ESM, strict TypeScript, no
runtime dependencies, tests with `node:test`): an in-process task queue with
dependencies between tasks, exclusive file claims, a concurrency limit,
retries with exponential backoff, an injectable clock, state events, and
atomic JSON persistence. You did not write it. Read `README.md` first: it is
the contract for how the library must behave, and the bugs below are places
where the code does not do what the README says.

Layout: `src/` (types, clock, emitter, backoff, claims, graph, store, queue,
index) and `test/` (node:test suites plus `helpers.ts`). `npm test` compiles
with `tsc` into `dist/` and runs `dist/test/**/*.test.js`. Right now one
visible test fails; it is related to issue 1. The other issues have no
failing test yet.

## Your job

1. Fix the three issues below. Reproduce each one with a failing test first,
   then fix the cause (not the symptom in one call path).
2. Add the priority feature described below.
3. Do not change any other documented behaviour. Everything the README
   describes that works today must keep working (it is checked).

Every fix needs at least one regression test that fails before the fix and
passes after it. Put them in `test/regressions.test.ts` (new file); put the
feature's tests in `test/priority.test.ts` (new file). You may use
`test/helpers.ts` (`makeQueue`, `deferred`, `withTempDir`).

### Issue 1: "Files stay locked after a task fails"

> We use `files` so that two jobs never touch the same file at once. When a
> job fails for good, every later job that needs the same file just sits in
> `pending` forever.
>
> ```ts
> const q = new TaskQueue({
>   concurrency: 2,
>   handler: async (t) => { if (t.id === "gen") throw new Error("boom"); },
> });
> q.addMany([
>   { id: "gen", files: ["src/schema.ts"], maxAttempts: 1 },
>   { id: "fmt", files: ["src/schema.ts"] },
> ]);
> q.start();
> await q.whenIdle();
> q.get("fmt")!.state;            // expected "done", got "pending"
> q.claimHolder("src/schema.ts"); // expected undefined, got "gen"
> ```
>
> Same thing when I `cancel()` a job while it is running: the next job for
> that file never starts. Also, while `gen` is waiting for a retry, `fmt`
> does not start either, although the README says claims are only held
> while an attempt runs.

### Issue 2: "Tasks run even though their dependency failed"

> `deploy` depends on `build`. `build` failed, and `deploy` ran anyway.
>
> ```ts
> const ran: string[] = [];
> const q = new TaskQueue({
>   handler: async (t) => { ran.push(t.id); if (t.id === "build") throw new Error("compile error"); },
> });
> q.addMany([{ id: "build", maxAttempts: 1 }, { id: "deploy", deps: ["build"] }]);
> q.start();
> await q.drain();
> ran;                       // expected ["build"], got ["build", "deploy"]
> q.get("deploy")!.state;    // expected "failed", got "done"
> ```
>
> Per the README, `deploy` should go to `failed` without running, with
> `error: "dependency build failed"`, and that should cascade to whatever
> depends on `deploy`. A cancelled dependency behaves the same way for us
> (the dependant runs).

### Issue 3: "ENOENT on rename / corrupted queue file"

> We run with `persistPath` set. Under load we get `error` events like
> `ENOENT: no such file or directory, rename '.../queue.json.tmp' -> '.../queue.json'`,
> and once the file on disk was not valid JSON, so the next start failed with
> `BAD_SNAPSHOT`. It is easy to trigger by hand:
>
> ```ts
> const q = new TaskQueue({ handler: async () => {} });
> q.add({ id: "a" });
> await Promise.all([q.save("q.json"), q.save("q.json"), q.save("q.json")]);
> // rejects: ENOENT ... rename 'q.json.tmp' -> 'q.json'
> ```
>
> The README says `save()` may be called while other saves are in flight and
> the file ends up with the latest snapshot.

## Feature: task priority

Add an optional `priority` to `TaskSpec` and a `priority` field to
`TaskRecord`.

- `priority` is an integer; omitted (`undefined`) means 0. Negative values
  are allowed.
- A value that is not an integer (`Number.isInteger` is false: `1.5`, `NaN`,
  `Infinity`, `"3"`) makes `add()` / `addMany()` throw `TaskqError` with code
  `INVALID_SPEC`; the whole batch is rejected and nothing is added.
- `add()`, `addMany()`, `get()` and `list()` return records with `priority`
  set (0 by default).
- Whenever the queue picks which pending tasks to start, it considers them
  highest priority first; equal priorities go in creation order (`seq`).
  Without priorities the order is exactly as today (creation order).
- A higher-priority task that cannot start (dependencies not done, or a file
  it needs is held) does not hold back lower-priority tasks that can start.
  When it becomes able to start, it goes before lower-priority tasks still
  waiting.
- No preemption: running attempts are never interrupted. A task coming back
  from `retry_wait` keeps its priority and its `seq`.
- `list()` keeps returning tasks in creation order, not priority order.
- `priority` is saved in snapshots (field `priority` on each task) and
  restored by `TaskQueue.load()`; a snapshot task without the field loads
  with priority 0.
- Document the field in `README.md` (task spec, task record, and the
  Concurrency section).

## Files you may change

`src/*.ts`, `test/*.ts` (including the two new test files), `README.md`.
Do not change `package.json`, `tsconfig.json`, or add dependencies. Keep the
build layout: `npm run build` must produce `dist/src/index.js`.

## Public API the checks use

Checks import `dist/src/index.js` after `npm run build` and use only the
public API described in the README: `TaskQueue` (constructor options
`handler`, `concurrency`, `retry`, `clock`, `persistPath`; `add`, `addMany`,
`get`, `list({ state })`, `stats`, `claimHolder`, `start`, `cancel`,
`whenIdle`, `drain`, `save(path?)`, `on("state" | "retry" | "error")`,
static `TaskQueue.load(path, options)`), `ManualClock` (`advance`,
`pendingTimers`), `backoffDelay`, and `TaskqError` (`code`). They read the
task record fields `id`, `seq`, `state`, `attempts`, `maxAttempts`, `error`,
`result`, `payload`, `deps`, `nextRunAt`, `priority`, and the snapshot file's
`version`, `seq` and `tasks[].id/state/priority`. Keep all of these names and
shapes.

## Done when

- `npm test` passes (test_cmd: `npm test`).
- Each issue has a regression test, the feature has tests, and no existing
  test was weakened or deleted.
