# Build `rollup`: a Swift CLI that sums a power log into watt-hours

## Goal

`rollup` reads a JSONL power log. Each line is one reading of one app's power draw. The tool integrates watts over time into watt-hours (Wh) per app, and groups the result by local hour or local day in a time zone you choose. The repo is a Swift package with an executable target `rollup` and a test target `rollupTests`. Today `Sources/rollup/main.swift` is a stub that prints usage and exits 2. Replace it with the real tool. The hidden checks run the built binary only (`.build/debug/rollup`) and read nothing else, so everything below is the contract.

## Environment

- Swift 6.4 on macOS, Foundation only. No packages, no network.
- Do not edit `Package.swift` or `sample.jsonl`.
- XCTest is not installed. Write tests with Swift Testing (`import Testing`, `@Test`, `#expect`). `@testable import rollup` works for the executable target.
- Keep logic out of `main.swift`: put parsing, integration, bucketing and output in other files under `Sources/rollup/` so tests can call them. `main.swift` only reads arguments and wires things together.

## Files you own

- `Sources/rollup/` (any number of `.swift` files)
- `Tests/rollupTests/` (any number of test files)
- `README.md` (keep it short; one usage example is enough)

`test_cmd` is `swift build && swift test`. It must pass. The hidden checks run `swift build -c debug` and then the binary.

## Command line

```
rollup [--tz <IANA>] [--by hour|day] [--top N] [--plugged | --battery] [--json] <file|->
```

| Flag | Meaning |
|---|---|
| `--tz <IANA>` | Time zone for the buckets, for example `America/New_York`. Default `UTC`. |
| `--by hour\|day` | Bucket size. Default `day`. |
| `--top N` | Keep only the N biggest apps in each bucket. N is an integer of at least 1. |
| `--plugged` | Count only intervals where both samples have `plugged: true`. |
| `--battery` | Count only intervals where both samples have `plugged: false`. |
| `--json` | Print JSON (shape below) instead of the table. |
| `-h`, `--help` | Print usage on stdout and exit 0. The usage text names every flag above. |

- The one positional argument is the input path. `-` means read stdin. Flags and the path may come in any order.
- `--tz`, `--by` and `--top` take their value from the next argument.
- Usage errors exit 2, print a message and the usage to stderr, and print nothing on stdout. These are usage errors: an unknown flag (anything starting with `-` other than `-` itself), a flag with no value, a `--by` value other than `hour` or `day`, a `--top` value that is not an integer of at least 1 (so `0`, `-1`, `x` fail), a `--tz` that `TimeZone(identifier:)` rejects (for example `Mars/Base`), `--plugged` together with `--battery`, no path, or more than one path.
- Order of failures: usage errors (exit 2) are decided first, before the input is opened. Then an unreadable input is exit 4. Then no valid samples is exit 3.

## Input

One JSON object per line, UTF-8:

```json
{"t": "2026-03-10T12:00:00Z", "app": "Safari", "watts": 8.5, "plugged": false}
```

- `t`: either a string `YYYY-MM-DDTHH:MM:SS`, then an optional `.` and one or more fraction digits, then `Z` or `+HH:MM` or `-HH:MM`; or a JSON number, which is epoch milliseconds. A string with no offset, any other string shape, or an impossible date or time (month 13, hour 24) is an unknown time format.
- `app`: a non-empty string. Case matters (`safari` and `Safari` are different apps).
- `watts`: a JSON number, finite and at least 0 (0 is fine).
- `plugged`: JSON `true` or `false`. The numbers `0`/`1` and strings are the wrong type.
- Extra fields are ignored.
- A line that is empty or only whitespace is ignored silently: not counted, no message. `\r\n` line endings work.
- Every other line that fails the rules above is a bad line (not JSON, not an object, field missing, wrong type, `watts` negative or not finite such as `1e999` or `NaN`, unknown time format). It is skipped and counted.
- Line numbers start at 1 and count every line, blank ones too.

For each bad line print one line on stderr, in file order, nothing else on that line:

```
skipped line N: <reason>
```

`<reason>` is short free text, at least one character, for example `watts is negative`. The checks read only `N`.

`samples` in the output is the number of valid lines (before any `--plugged`/`--battery` filter). `skipped` is the number of bad lines.

## Integration rule

1. Group the valid samples by `app` (exact string). Sort each app's samples by time, ascending. Samples with equal time keep their file order. Samples of different apps never pair.
2. Take each consecutive pair `a`, `b` of one app. `dt` = `b.t - a.t` in seconds.
3. If `dt > 10`, the pair counts as 0 Wh: the machine slept. `dt` of exactly 10 counts. If `dt` is 0, the pair adds nothing.
4. Otherwise use the **trapezoid rule**: energy in Wh = `(a.watts + b.watts) / 2 * dt / 3600`.
5. `--plugged` / `--battery`: filtering works on pairs. A pair counts only if **both** samples match the filter. A pair with one plugged and one unplugged sample counts for neither filter. Without a filter, every pair counts. The gap rule runs on the full sample list of the app, not on the filtered one.
6. A pair that crosses a bucket boundary (see below) is split at the boundary. The watts at the boundary are linearly interpolated: `w(x) = a.watts + (b.watts - a.watts) * (x - a.t) / dt`. Each part uses the trapezoid rule with its own end watts. Do not split the pair's energy by time share.

Worked example (verified). One app, `Safari`, `--json`, defaults:

```
12:00:00Z  10 W
12:00:02Z  20 W      pair 1: (10+20)/2 * 2 s = 30 Ws
12:00:04Z  20 W      pair 2: (20+20)/2 * 2 s = 40 Ws
12:00:20Z  20->30 W  pair 3: dt = 16 s > 10, counts 0
12:00:22Z  30 W      pair 4: (30+30)/2 * 2 s = 60 Ws
```

Total 130 watt-seconds = 130 / 3600 = 0.036111 Wh, shown as `0.036`.

## Buckets

- `--by day`: a bucket is one local calendar day, from local midnight to the next local midnight.
- `--by hour`: a bucket is one local clock hour, from a local `HH:00:00` to the next. In a zone with a 30-minute offset such as `Asia/Kolkata` (+05:30) the hours start at :30 UTC.
- Buckets are real time spans in the zone, not wall-clock arithmetic. Never build one by adding 3600 or 86400 seconds to a start. Foundation's `Calendar` with its `timeZone` set, and `dateInterval(of: .hour / .day, for:)`, gives the right boundaries.
- DST consequences, with a real 2026 date. `America/New_York` springs forward on Sunday 2026-03-08 at 02:00 EST (07:00Z). That local day lasts 23 hours. There is no 02:00 hour: after the `01:00-05:00` hour comes the `03:00-04:00` hour. It falls back on Sunday 2026-11-01 at 02:00 EDT (06:00Z). That local day lasts 25 hours. The 01:00 hour happens twice and gives two separate buckets, `01:00-04:00` (05:00Z to 06:00Z) and `01:00-05:00` (06:00Z to 07:00Z).
- Bucket label (`start`): for `day`, the local date `YYYY-MM-DD`. For `hour`, the local start time with the zone offset at that start: `YYYY-MM-DDTHH:00:00+HH:MM` or `-HH:MM`. UTC prints `+00:00`, never `Z`. This label is what keeps the two 01:00 hours apart.
- Buckets are listed oldest first. A bucket exists only if some counted pair (or part of a pair) of positive length lies in it. An app is listed in a bucket only if some counted part of its pairs lies in it. An app whose pairs are all gaps or filtered out is not listed. No buckets means an empty list.
- Inside a bucket, sort apps by unrounded Wh descending; equal Wh sorts by app name ascending (plain code-point order). `--top N` then keeps the first N apps of each bucket.
- `total_wh` of a bucket is the sum of all its apps (before `--top` cuts anything), computed from the unrounded values and rounded once. It is not the sum of the rounded app values.

DST worked example (verified): `America/New_York`, `--by hour`, `Xcode` has 20 W at 06:59:56Z and 40 W at 07:00:04Z (the instant 07:00:00Z is 03:00 EDT, right after the spring-forward). The pair has `dt` = 8 s. The boundary is 4 s in, so `w(boundary)` = 20 + 20 * 4/8 = 30 W.

- Part 1, bucket `2026-03-08T01:00:00-05:00`: (20+30)/2 * 4 s = 100 Ws = 0.027778 Wh -> `0.028`.
- Part 2, bucket `2026-03-08T03:00:00-04:00`: (30+40)/2 * 4 s = 140 Ws = 0.038889 Wh -> `0.039`.

## Output

Rounding: every Wh number printed is rounded to 3 decimals (half away from zero), once, at the end.

### `--json`

One JSON object on stdout, then a newline. Keys are sorted alphabetically at every level (`JSONEncoder` with `.sortedKeys`), compact or pretty both fine. Shape:

```json
{
  "buckets": [
    {
      "apps": [ { "app": "Xcode", "wh": 0.028 } ],
      "start": "2026-03-08T01:00:00-05:00",
      "total_wh": 0.028
    },
    {
      "apps": [ { "app": "Xcode", "wh": 0.039 } ],
      "start": "2026-03-08T03:00:00-04:00",
      "total_wh": 0.039
    }
  ],
  "by": "hour",
  "samples": 2,
  "skipped": 0,
  "tz": "America/New_York"
}
```

- `by`: `"hour"` or `"day"`. `tz`: the zone name exactly as given, or `"UTC"` by default. `samples` and `skipped`: integers. `buckets`: array (possibly empty). `apps`: array in the sort order above, each with `app` (string) and `wh` (number). `total_wh`: number. No other keys anywhere. App names print exactly as read (non-ASCII is fine).
- That example is the output of `rollup --json --by hour --tz America/New_York <file>` for a file holding the two Xcode samples above.

### Table (no `--json`)

For each bucket, in order:

```
<start>  total <wh> Wh
  <app>  <wh> Wh
```

- The header is the `start` label, two spaces, `total `, the bucket total with exactly 3 decimals, ` Wh`.
- Each app line is two spaces, the app name, then at least two spaces (pad so the numbers line up if you like), the Wh with exactly 3 decimals, ` Wh`.
- After the last bucket, always print one footer line: `samples: <V>, skipped: <K>`. With no buckets, the footer is the only line.

Example for the 5-line Safari file above (`rollup file.jsonl`):

```
2026-03-10  total 0.036 Wh
  Safari  0.036 Wh
samples: 5, skipped: 0
```

## Exit codes

| Code | When | stdout |
|---|---|---|
| 0 | Success. This includes valid samples that produce no energy (a single sample, or everything filtered out): an empty `buckets` list. | the result |
| 2 | Bad usage, as listed under "Command line". | empty |
| 3 | The input has zero valid samples (an empty file counts). The `skipped line` messages are still printed. | empty |
| 4 | The path cannot be read (missing, a directory, no permission). | empty |

Messages for 2, 3 and 4 go to stderr.

## Tests to write

Add Swift Testing tests under `Tests/rollupTests/` for at least: the trapezoid rule and the 10 s gap rule (10 s counts, 11 s does not), the boundary split with interpolation, one DST day (the two 01:00 hours or the missing 02:00 hour), parsing each kind of bad line, and the `--plugged`/`--battery` pair rule. Hidden checks do not read test names or counts.

## What the hidden checks read

The binary `.build/debug/rollup` after `swift build -c debug`; the flags `--tz`, `--by`, `--top`, `--plugged`, `--battery`, `--json`, `--help`, `-`; stdout JSON keys `buckets`, `by`, `samples`, `skipped`, `tz`, and per bucket `start`, `total_wh`, `apps[].app`, `apps[].wh`; table header, app and footer lines as shown; stderr lines `skipped line N: <reason>`; exit codes 0, 2, 3, 4.
