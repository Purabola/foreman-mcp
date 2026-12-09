import Foundation

let usage = """
usage: rollup [--tz <IANA>] [--by hour|day] [--top N] [--plugged | --battery] [--json] <file|->

Summarise a JSONL power log into watt-hours per app, per local hour or day.

  --tz <IANA>   time zone for the buckets (default UTC)
  --by hour|day bucket size (default day)
  --top N       keep the N biggest apps in each bucket
  --plugged     only intervals where both samples are plugged in
  --battery     only intervals where both samples are on battery
  --json        print JSON instead of a table
  -h, --help    show this text

Exit codes: 0 ok, 2 bad usage, 3 no valid samples, 4 file not readable.

"""

func fail(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func usageError(_ message: String) -> Never {
    fail(2, "rollup: \(message)\n" + usage)
}

var args = Array(CommandLine.arguments.dropFirst())
if args.contains("--help") || args.contains("-h") {
    print(usage, terminator: "")
    exit(0)
}

var tzName = "UTC"
var grain = Grain.day
var top: Int? = nil
var plugged = false
var battery = false
var json = false
var inputs: [String] = []

var idx = 0
func value(for flag: String) -> String {
    idx += 1
    guard idx < args.count else { usageError("\(flag) needs a value") }
    return args[idx]
}
while idx < args.count {
    let a = args[idx]
    switch a {
    case "--tz": tzName = value(for: a)
    case "--by":
        let v = value(for: a)
        guard let g = Grain(rawValue: v) else { usageError("--by must be hour or day, got \(v)") }
        grain = g
    case "--top":
        let v = value(for: a)
        guard let n = Int(v), n >= 1 else { usageError("--top needs a positive integer, got \(v)") }
        top = n
    case "--plugged": plugged = true
    case "--battery": battery = true
    case "--json": json = true
    default:
        if a == "-" || !a.hasPrefix("-") { inputs.append(a) } else { usageError("unknown flag \(a)") }
    }
    idx += 1
}
if plugged && battery { usageError("--plugged and --battery cannot be combined") }
guard inputs.count == 1 else { usageError(inputs.isEmpty ? "missing input file" : "only one input file is allowed") }
guard let tz = TimeZone(identifier: tzName), !tzName.isEmpty else { usageError("unknown time zone \(tzName)") }

let data: Data
if inputs[0] == "-" {
    data = FileHandle.standardInput.readDataToEndOfFile()
} else {
    do { data = try Data(contentsOf: URL(fileURLWithPath: inputs[0])) } catch { fail(4, "rollup: cannot read \(inputs[0])") }
}

var samples: [Sample] = []
var skipped = 0
let lines = data.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
for (i, raw) in lines.enumerated() {
    let n = i + 1
    guard let line = String(data: raw, encoding: .utf8) else {
        skipped += 1
        FileHandle.standardError.write(Data("skipped line \(n): invalid UTF-8\n".utf8))
        continue
    }
    switch parseLine(line) {
    case .blank: break
    case .sample(let s): samples.append(s)
    case .bad(let reason):
        skipped += 1
        FileHandle.standardError.write(Data("skipped line \(n): \(reason)\n".utf8))
    }
}
if samples.isEmpty { fail(3, "rollup: no valid samples") }

let filter: PluggedFilter = plugged ? .plugged : (battery ? .battery : .any)
let result = rollup(samples: samples, bucketer: Bucketer(tz: tz, grain: grain), filter: filter)
let report = Report(by: grain.rawValue, tz: tzName, samples: samples.count, skipped: skipped,
                    buckets: makeRows(result, top: top))
print(json ? renderJSON(report) : renderTable(report), terminator: "")
