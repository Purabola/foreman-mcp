# Ballast mutants

Five small, deliberately broken copies of [`../reference`](../reference), kept as
unified diffs, plus `check.mjs` that proves the hidden suite
([`../hidden`](../hidden)) catches each one.

This is the mutation check from
[`docs/benchmark-ballast.md`](../../../../docs/benchmark-ballast.md): a suite
that only passes the reference could still be testing the reference's quirks
instead of the behaviour `../task/SPEC.md` requires. Each patch breaks exactly
one behaviour the SPEC fixes; the suite must fail at least one check for every
patch. A patch is never softened to make it pass: if a mutant is not caught, the
suite has a gap and `check.mjs` reports it as a finding.

The mutants may read the reference source; the hidden suite may not. Nothing here
is used by the graded task.

## Layout

| file | breaks | SPEC |
|---|---|---|
| `01-no-band-stickiness.patch` | the hold/top-up band forgets the previous action; only the fresh `T+2` / `T-5` rows remain | §8.6 |
| `02-non-atomic-write.patch` | `config.json` / `state.json` are written in place (`writeFileSync`) instead of temp file + fsync + rename | §11.3 |
| `03-dst-as-utc.patch` | leave instants are the wall-clock value taken as UTC; no zone offset, so a DST gap or overlap is ignored | §10.2 |
| `04-no-stale-check.patch` | an unchanged `seq` is never stale; the 10 s rule is skipped | §6.3 |
| `05-pipeline-out-of-order.patch` | client commands no longer share the `serialize` queue, and `config.get` is deliberately 5 ms slow, so pipelined replies come back in completion order, not request order | §12.1 |

Each patch touches one file and is a handful of lines. It is a diff against the
reference, applied from inside a copy of it:

```sh
git apply 01-no-band-stickiness.patch
```

## Usage

```sh
node bench/tasks/ballast/mutants/check.mjs            # full check, exits 0/1
node bench/tasks/ballast/mutants/check.mjs --only stale
node bench/tasks/ballast/mutants/check.mjs --jobs 1 --keep
```

| flag | meaning |
|---|---|
| `--jobs N` | mutant suites at once, default 1, maximum 4. The baseline always runs alone first. |
| `--only NAME` | run only mutants whose name contains `NAME` |
| `--keep` | keep the temp work tree and its `hidden.json` files |

Requirements: Node 26, `git`, `npm`. The reference has two dev dependencies
(`typescript`, `@types/node`); `npm ci` needs them in the npm cache or a network
connection. Full check is 6 hidden-suite runs (baseline + 5 mutants), about
2 minutes with the default one at a time.

Keep `--jobs` at 1 when timing-sensitive results matter. The `non-atomic-write`
catch is a real-time race inside the suite's kill -9 loop: with a second suite
running at the same time the machine may be slow enough that the kill lands
before the daemon starts writing, and the mutant hides. That was observed once
with `--jobs 2` even though the same mutant was caught 3/3 sequentially. The
other four mutants are not timing-sensitive.

## What `check.mjs` does

1. Copies the reference into a fresh temp dir, skipping `node_modules`, `dist`
   and `.git`, and runs `npm ci` and `npm run build` once.
2. Runs the hidden suite against that unpatched build. It must be 100%
   (`failed === 0`, `passRate === 1`, `total > 0`), otherwise the check fails:
   a suite that does not pass the reference cannot prove anything.
3. For each patch: clones the installed, built tree (APFS `cp -c -R`, with a
   recursive-copy fallback), applies the patch with `git apply`, runs
   `npm run build` and fails loudly if the build or `dist/daemon.js` /
   `dist/cli.js` is missing, then runs
   `hidden/run.mjs --ws <dir> --out <file>`.
4. Prints a table of mutant → number of failing checks → the failing titles, and
   writes `results.json`.
5. Exits 0 only when the reference is perfect, every mutant could be built and
   run, and every mutant failed at least one check. A missed mutant, a broken
   build or a failed baseline exits 1.

`results.json`:

```json
{
  "reference": { "passed": 88, "failed": 0, "total": 88, "passRate": 1, "durationMs": 19000 },
  "mutants": [
    {
      "name": "no-band-stickiness",
      "patch": "01-no-band-stickiness.patch",
      "caught": true,
      "failingCount": 3,
      "failing": [{ "title": "policy: …", "group": "policy", "error": "…" }],
      "error": null,
      "durationMs": 27000
    }
  ],
  "ok": true,
  "reason": null,
  "durationMs": 110000
}
```

The temp tree is removed at the end unless `--keep` is given. The only file the
script writes inside the repo is `results.json`.

## Verified results

Measured on 2026-12-09, Node 26.13.1, macOS, reference `npm ci` + `npm run build`:

- Unpatched reference: **88/88 passed, 100%, three runs in a row** (18.9–19.3 s).
- A full `node check.mjs` run: **PASS in 131.1 s** — baseline 88/88 in 19.8 s,
  all five mutants caught (3, 1, 16, 1, 1 failing checks respectively).
- Every mutant was caught on the first run. The hidden-suite run for a mutant
  takes 20–23 s; `non-atomic-write` was caught in 4 sequential runs out of 4
  (3 standalone runs and the full check).

| mutant | failing | failing check(s) |
|---|---|---|
| `no-band-stickiness` | 3 | `policy: sticky charging holds until the level reaches the target`; `policy: the SPEC 8.6 worked example runs poll by poll`; `policy: the heat guard leaves at 37.0 C without touching the band memory` |
| `non-atomic-write` | 1 | `persistence: config.json and state.json survive a kill -9 in the middle of a write burst` |
| `dst-as-utc` | 16 | all 15 `schedule` checks (plus `persistence: mode, target and rate survive kill -9 and a restart`, whose `next` changes) |
| `no-stale-check` | 1 | `faults: a frozen seq stays good for 10 s of clock and is then stale` |
| `pipeline-out-of-order` | 1 | `protocol: ten requests pipelined in one write get their replies in request order` |

### The atomic-write mutant and timing

`non-atomic-write` is the only mutant whose catch depends on real-time luck: the
hidden check kills the daemon with `kill -9` 2–4 ms into a burst of eight
`config.set` commands and then validates both JSON files. An in-place
`writeFileSync` truncates the file before writing it, so a kill in that window
leaves an empty `config.json`; a kill after the write leaves valid JSON. It was
caught **4 sequential runs out of 4** here, including the full `check.mjs` run
(the burst check failed each time with `config.json is not valid JSON:
Unexpected end of input`). A full `check.mjs` run with `--jobs 2` did miss it
while another suite competed for the CPU: the kill landed before the daemon
started writing and the old file was still valid.
That is why the default is one suite at a time; see the usage flags. On a much
faster or much slower machine the rate can differ, so run `check.mjs` a few
times if in doubt. If it is ever not caught, that is a gap in the kill-loop
check, not a reason to change the patch.

## The patches in detail

- **01 no-band-stickiness** (`src/policy.ts`): removes the two sticky rows from
  `holdAction` (`sail` stays while `L > T`, `charge` stays while `L < T`) and the
  sticky `charge` row from `topupAction`. The band now only looks at the current
  level. The `band` parameter is left unused on purpose; the module keeps its
  memory, it is just ignored.
- **02 non-atomic-write** (`src/persist.ts`): `atomicWriteFile` becomes
  `writeFileSync(filePath, data)`. No temp file, no `fsync`, no `rename`. The
  unused imports and `tempCounter` are left in so the diff stays a few lines.
- **03 dst-as-utc** (`src/schedule.ts`): `leaveInstant` returns the UTC
  wall-clock value directly. Normal days in a non-UTC zone are off by the zone
  offset; the spring-forward gap and the fall-back overlap are ignored. This is
  how a build that treats every day as UTC behaves.
- **04 no-stale-check** (`src/device.ts`): `isStale` always returns `false`. The
  `lastSeq` / `seqSince` bookkeeping is gone, so §6.3 never fires and a frozen
  `seq` reads as good forever.
- **05 pipeline-out-of-order** (`src/server.ts`): `dispatch` no longer wraps the
  handler in `serialize`, so commands from one pipelined write run concurrently,
  and the cheap `config.get` handler waits 5 ms before its reply. The ten-request
  pipelining check sees `config.get` replies after later `status` replies. The
  global queue still exists for the real-time poll loop; only command dispatch
  leaves it.

## Notes and limits

- The patches are against the reference as committed; a reference change means
  regenerating them (`git diff` from a copy of the reference). `check.mjs` fails
  visibly if `git apply` no longer matches.
- Only `hidden/run.mjs` is used; the suite is never imported. The mutants are
  built programs started over sockets, like the suite expects.
- `--jobs` above 1 mostly saves time on machines with many cores; the hidden
  suite already runs its own tests four at a time. Keep it at 1 when
  timing-sensitive results matter, especially for `non-atomic-write`: with one
  other suite running, the kill -9 burst check can miss the in-place write.
- `results.json` is regenerated by every run; it is a record of the last run,
  not a golden file.
