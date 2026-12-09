import Foundation

struct AppRow: Codable, Equatable {
    var app: String
    var wh: Double
}

struct BucketRow: Codable, Equatable {
    var start: String
    var totalWh: Double
    var apps: [AppRow]

    enum CodingKeys: String, CodingKey {
        case start, apps
        case totalWh = "total_wh"
    }
}

struct Report: Codable, Equatable {
    var by: String
    var tz: String
    var samples: Int
    var skipped: Int
    var buckets: [BucketRow]
}

func round3(_ x: Double) -> Double {
    (x * 1000).rounded() / 1000
}

/// Sort apps by unrounded Wh descending, then name ascending; apply --top; round at the end.
func makeRows(_ result: RollupResult, top: Int?) -> [BucketRow] {
    result.buckets.map { b in
        let total = b.wh.values.reduce(0, +)
        var apps = b.wh.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }
        if let top = top { apps = Array(apps.prefix(top)) }
        return BucketRow(start: b.key, totalWh: round3(total), apps: apps.map { AppRow(app: $0.key, wh: round3($0.value)) })
    }
}

func renderJSON(_ report: Report) -> String {
    let enc = JSONEncoder()
    enc.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let data = try! enc.encode(report)
    return String(decoding: data, as: UTF8.self) + "\n"
}

func renderTable(_ report: Report) -> String {
    var out = ""
    for b in report.buckets {
        out += "\(b.start)  total \(String(format: "%.3f", b.totalWh)) Wh\n"
        let width = b.apps.map { $0.app.count }.max() ?? 0
        for a in b.apps {
            let pad = String(repeating: " ", count: width - a.app.count)
            out += "  \(a.app)\(pad)  \(String(format: "%.3f", a.wh)) Wh\n"
        }
    }
    out += "samples: \(report.samples), skipped: \(report.skipped)\n"
    return out
}
