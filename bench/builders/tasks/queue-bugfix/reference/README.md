# taskq

An in-process task queue for Node: dependencies between tasks, exclusive
file claims, a concurrency limit, retries with exponential backoff, state
events, and persistence to a JSON file. No runtime dependencies.

```ts
import { TaskQueue } from "taskq";

const queue = new TaskQueue<{ cmd: string }>({
  concurrency: 4,
  retry: { maxAttempts: 3, baseMs: 200, factor: 2, maxMs: 5_000 },
  persistPath: ".taskq/queue.json",
  handler: async (task, { attempt, signal }) => runCommand(task.payload!.cmd, { signal }),
});

queue.addMany([
  { id: "gen", files: ["src/schema.ts"], payload: { cmd: "npm run gen" } },
  { id: "lint", deps: ["gen"], payload: { cmd: "npm run lint" } },
  { id: "test", deps: ["gen"], files: ["coverage/"], payload: { cmd: "npm test" } },
]);
queue.on("state", ({ id, from, to }) => console.log(id, from, "->", to));
queue.start();
await queue.drain();
```

## Building and testing

```
npm ci
npm run build     # tsc -> dist/
npm test          # tsc, then node --test over dist/test
```

Source is in `src/`, tests in `test/`; both compile to `dist/` (`dist/src/index.js` is the entry point).

## Concepts

### Task states

| state | meaning |
|---|---|
| `pending` | waiting for dependencies, a free slot, or its files |
| `running` | an attempt is in progress |
| `retry_wait` | an attempt failed; the next one starts at `nextRunAt` |
| `done` | an attempt succeeded (terminal) |
| `failed` | the last allowed attempt failed, or a dependency did not succeed (terminal) |
| `cancelled` | `cancel(id)` was called before the task finished (terminal) |

### Dependencies

`deps` lists ids of tasks that must reach `done` before this task may start.
Dependencies must already exist or be in the same `addMany()` batch; unknown
ids and cycles are rejected (`UNKNOWN_DEP`, `CYCLE`).

If a dependency ends `failed` or `cancelled`, the dependant can never run: it
moves straight from `pending` to `failed` without an attempt (`attempts`
stays 0) and its `error` is `"dependency <id> <state>"`, for example
`"dependency build failed"`. This cascades to the dependant's own dependants.

### File claims

`files` lists paths the task needs exclusive access to. Two running tasks
never hold the same file. Paths are normalised first (`./src/a.ts`,
`src//a.ts` and `src\a.ts` are the same file). A task acquires all of its
files at once or waits; a task that is waiting for files does not block
other tasks that can start.

Claims are held only while an attempt runs. They are released when the
attempt ends, whatever the outcome (success, failure, or cancellation), and
acquired again before a retry. `claimHolder(file)` tells you who holds a
file right now.

### Concurrency

At most `concurrency` attempts run at the same time (default 1). Among the
pending tasks that can start, higher `priority` starts first (default 0,
any integer, negative allowed); equal priorities start in creation order. A
high-priority task that cannot start yet (dependencies not done, or a file
is held) does not hold back others. Running attempts are never preempted.

### Retries

A task gets `maxAttempts` attempts in total (queue default `retry.maxAttempts`,
or per task). After failed attempt *n* the next attempt waits
`backoffDelay(n) = min(baseMs * factor^(n-1), maxMs)`: with the defaults
(`baseMs` 100, `factor` 2, `maxMs` 30000) that is 100, 200, 400, ... ms.
When no attempts are left the task is `failed` and `error` holds the message
of the last error.

### Clock

All timing goes through a `Clock` (`now`, `setTimeout`, `clearTimeout`).
The default is the system clock. Tests use `ManualClock`, which only moves
when you call `advance(ms)` or `set(time)`; due timers fire synchronously
inside that call.

### Persistence

`save(path?)` writes a snapshot (`{ version: 1, savedAt, seq, tasks }`) as
pretty-printed JSON. The write is atomic: a temp file next to the target is
written, fsynced and renamed over the target, so readers never see a partial
file. `save()` may be called at any time, also while other saves are in
flight: the snapshot is taken when `save()` is called, writes happen one at a
time in call order, and the file always ends up holding the snapshot of the
latest call.

With `persistPath` set the queue saves itself after every change (add and
every state change). Errors from these automatic saves are emitted as
`error` events.

`TaskQueue.load(path, options)` rebuilds a queue from a snapshot. Tasks that
were `running` or `retry_wait` come back as `pending` with their attempt
count kept. A missing file gives an empty queue; a malformed one throws
`BAD_SNAPSHOT`. The loaded queue is not started.

## API

### `new TaskQueue<P>(options)`

| option | default | |
|---|---|---|
| `handler(task, { attempt, signal })` | required | runs one attempt; throw or reject to fail it; the resolved value becomes `result` |
| `concurrency` | 1 | most attempts at once |
| `retry` | `{ maxAttempts: 3, baseMs: 100, factor: 2, maxMs: 30000 }` | any subset |
| `clock` | `systemClock` | |
| `persistPath` | none | autosave target and default `save()` path |

### Methods

| method | |
|---|---|
| `add(spec)` / `addMany(specs)` | adds tasks; returns copies of the new records; a batch is all-or-nothing |
| `get(id)` | copy of the record, or `undefined` |
| `list({ state? })` | copies of all records in creation order, optionally filtered by one state or an array of states |
| `stats()` | count per state plus `total` |
| `claimHolder(file)` | id of the running task holding `file`, or `undefined` |
| `start()` / `stop()` | start or pause dispatching; running attempts are not interrupted by `stop()` |
| `cancel(id)` | cancels a non-terminal task; a running attempt's `signal` is aborted, its slot is freed at once, and its eventual outcome is ignored; returns `false` for unknown or finished tasks |
| `whenIdle()` | resolves when nothing is running and nothing else can start right now (tasks in `retry_wait` do not count) |
| `drain()` | resolves when every task is terminal |
| `snapshot()` | the current state as a plain object |
| `save(path?)` | see Persistence |
| `TaskQueue.load(path, options)` | see Persistence |
| `on(event, fn)` / `once` / `off` | events below; `on` returns an unsubscribe function |

### Task spec

```ts
{ id: string; deps?: string[]; files?: string[]; payload?: P; maxAttempts?: number; priority?: number }
```

`priority` must be an integer (default 0); anything else throws `INVALID_SPEC`.

### Task record

`{ id, seq, deps, files, payload, priority, state, attempts, maxAttempts, createdAt, updatedAt, nextRunAt, result?, error }`.
`seq` is the creation order (1, 2, 3, ...) and keeps counting after a reload.

### Events

| event | payload |
|---|---|
| `state` | `{ id, from, to }`; `from` is `null` when the task is added |
| `retry` | `{ id, attempt, delayMs, error }` when an attempt failed and a retry is scheduled |
| `error` | an `Error` (autosave failures, exceptions thrown by listeners) |

### Errors

Invalid input throws `TaskqError` with a `code`: `INVALID_SPEC`,
`DUPLICATE_ID`, `UNKNOWN_DEP`, `CYCLE`, `BAD_SNAPSHOT`, `NO_PATH`.

### Other exports

`ManualClock`, `systemClock`, `backoffDelay(failures, policy?)`,
`normalizeRetry`, `ClaimTable`, `normalizeClaimPath`, `findCycle`,
`readSnapshot`, `writeJsonAtomic`, `decodeSnapshot`, `DEFAULT_RETRY`,
`TASK_STATES`, `TERMINAL_STATES`, `isTerminal`.
