import Foundation

struct Sample {
    var t: Double          // seconds since the Unix epoch
    var app: String
    var watts: Double
    var plugged: Bool
}

enum ParseResult {
    case sample(Sample)
    case blank
    case bad(String)
}

private struct RawLine: Decodable {
    var t: RawTime
    var app: String
    var watts: Double
    var plugged: Bool
}

private enum RawTime: Decodable {
    case ms(Double)
    case text(String)

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let d = try? c.decode(Double.self) {
            self = .ms(d)
        } else if let s = try? c.decode(String.self) {
            self = .text(s)
        } else {
            throw DecodingError.typeMismatch(
                RawTime.self,
                .init(codingPath: decoder.codingPath, debugDescription: "t must be a string or a number"))
        }
    }
}

func parseLine(_ line: String) -> ParseResult {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return .blank }
    let raw: RawLine
    do {
        raw = try JSONDecoder().decode(RawLine.self, from: Data(trimmed.utf8))
    } catch let DecodingError.keyNotFound(key, _) {
        return .bad("missing field \"\(key.stringValue)\"")
    } catch let DecodingError.typeMismatch(_, ctx) {
        if ctx.codingPath.isEmpty { return .bad("not a JSON object") }
        return .bad("wrong type for \"\(ctx.codingPath.map { $0.stringValue }.joined(separator: "."))\"")
    } catch let DecodingError.valueNotFound(_, ctx) {
        return .bad("wrong type for \"\(ctx.codingPath.map { $0.stringValue }.joined(separator: "."))\"")
    } catch {
        return .bad("not valid JSON")
    }
    if raw.app.isEmpty { return .bad("empty app name") }
    if !raw.watts.isFinite { return .bad("watts is not finite") }
    if raw.watts < 0 { return .bad("watts is negative") }
    let t: Double
    switch raw.t {
    case .ms(let ms):
        if !ms.isFinite { return .bad("t is not finite") }
        t = ms / 1000
    case .text(let s):
        guard let parsed = parseISO(s) else { return .bad("unknown time format") }
        t = parsed
    }
    return .sample(Sample(t: t, app: raw.app, watts: raw.watts, plugged: raw.plugged))
}

/// ISO 8601 `YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)` to epoch seconds.
func parseISO(_ s: String) -> Double? {
    let u = Array(s.utf8)
    var i = 0
    func digits(_ n: Int) -> Int? {
        guard i + n <= u.count else { return nil }
        var v = 0
        for k in 0..<n {
            let c = u[i + k]
            guard c >= 48 && c <= 57 else { return nil }
            v = v * 10 + Int(c - 48)
        }
        i += n
        return v
    }
    func lit(_ c: Character) -> Bool {
        guard i < u.count, u[i] == c.asciiValue! else { return false }
        i += 1
        return true
    }
    guard let y = digits(4), lit("-"), let mo = digits(2), lit("-"), let d = digits(2),
          lit("T"), let h = digits(2), lit(":"), let mi = digits(2), lit(":"), let sec = digits(2)
    else { return nil }
    var frac = 0.0
    if lit(".") {
        var scale = 0.1
        var n = 0
        while i < u.count, u[i] >= 48, u[i] <= 57 {
            frac += Double(u[i] - 48) * scale
            scale /= 10
            n += 1
            i += 1
        }
        if n == 0 { return nil }
    }
    var offset = 0
    if lit("Z") {
        offset = 0
    } else if i < u.count, u[i] == 43 || u[i] == 45 {
        let sign = u[i] == 45 ? -1 : 1
        i += 1
        guard let oh = digits(2), lit(":"), let om = digits(2), oh <= 23, om <= 59 else { return nil }
        offset = sign * (oh * 3600 + om * 60)
    } else {
        return nil
    }
    guard i == u.count else { return nil }
    guard (1...12).contains(mo), h <= 23, mi <= 59, sec <= 59 else { return nil }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
    let dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]
    guard (1...dim).contains(d) else { return nil }
    // days from civil (Howard Hinnant)
    let yy = mo <= 2 ? y - 1 : y
    let era = (yy >= 0 ? yy : yy - 399) / 400
    let yoe = yy - era * 400
    let doy = (153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5 + d - 1
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    let days = era * 146097 + doe - 719468
    return Double(days * 86400 + h * 3600 + mi * 60 + sec - offset) + frac
}
