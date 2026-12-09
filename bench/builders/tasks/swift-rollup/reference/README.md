# rollup

`rollup` reads a JSONL power log (one `{"t","app","watts","plugged"}` sample per line) and prints the energy used per app, per local hour or day.

    swift run rollup --tz America/New_York --by hour --top 3 --json sample.jsonl

Energy uses the trapezoid rule; gaps longer than 10 s count as 0. See spec.md for the full rules, exit codes and JSON shape.
