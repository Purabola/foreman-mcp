import Foundation

enum Grain: String {
    case hour, day
}

enum PluggedFilter {
    case any, plugged, battery

    func accepts(_ s: Sample) -> Bool {
        switch self {
        case .any: return true
        case .plugged: return s.plugged
        case .battery: return !s.plugged
        }
    }
}

struct Bucket {
    var start: Double
    var key: String
    var wh: [String: Double] = [:]
}

let maxGapSeconds = 10.0

/// Energy in Wh of a segment whose power is linear between (w0 at t0) and (w1 at t1).
func trapezoidWh(_ w0: Double, _ w1: Double, seconds: Double) -> Double {
    (w0 + w1) / 2 * seconds / 3600
}

struct Bucketer {
    let calendar: Calendar
    let tz: TimeZone
    let grain: Grain

    init(tz: TimeZone, grain: Grain) {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = tz
        calendar = c
        self.tz = tz
        self.grain = grain
    }

    /// The bucket (start, end) that holds `t`.
    func interval(containing t: Double) -> (start: Double, end: Double) {
        let date = Date(timeIntervalSince1970: t)
        let comp: Calendar.Component = grain == .hour ? .hour : .day
        let di = calendar.dateInterval(of: comp, for: date)!
        return (di.start.timeIntervalSince1970, di.end.timeIntervalSince1970)
    }

    func key(forStart start: Double) -> String {
        let date = Date(timeIntervalSince1970: start)
        let c = calendar.dateComponents([.year, .month, .day, .hour], from: date)
        let day = String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
        if grain == .day { return day }
        let off = tz.secondsFromGMT(for: date)
        let a = abs(off)
        return String(format: "%@T%02d:00:00%@%02d:%02d", day, c.hour!, off < 0 ? "-" : "+", a / 3600, (a % 3600) / 60)
    }
}

struct RollupResult {
    var buckets: [Bucket]
}

func rollup(samples: [Sample], bucketer: Bucketer, filter: PluggedFilter) -> RollupResult {
    var byApp: [String: [Sample]] = [:]
    for s in samples { byApp[s.app, default: []].append(s) }
    var buckets: [Double: Bucket] = [:]
    for (app, list) in byApp {
        let sorted = list.enumerated().sorted {
            $0.element.t != $1.element.t ? $0.element.t < $1.element.t : $0.offset < $1.offset
        }.map { $0.element }
        guard sorted.count >= 2 else { continue }
        for i in 1..<sorted.count {
            let a = sorted[i - 1], b = sorted[i]
            let dt = b.t - a.t
            if dt <= 0 || dt > maxGapSeconds { continue }
            if !(filter.accepts(a) && filter.accepts(b)) { continue }
            var cur = a.t
            var wCur = a.watts
            while cur < b.t {
                let iv = bucketer.interval(containing: cur)
                let end = min(b.t, iv.end)
                let wEnd = end == b.t ? b.watts : a.watts + (b.watts - a.watts) * (end - a.t) / dt
                var bucket = buckets[iv.start] ?? Bucket(start: iv.start, key: bucketer.key(forStart: iv.start))
                bucket.wh[app, default: 0] += trapezoidWh(wCur, wEnd, seconds: end - cur)
                buckets[iv.start] = bucket
                cur = end
                wCur = wEnd
            }
        }
    }
    return RollupResult(buckets: buckets.values.sorted { $0.start < $1.start })
}
