import Foundation
import Testing
@testable import rollup

private func sample(_ t: String, _ w: Double, app: String = "A", plugged: Bool = false) -> Sample {
    Sample(t: parseISO(t)!, app: app, watts: w, plugged: plugged)
}

private func run(_ s: [Sample], tz: String = "UTC", grain: Grain = .day, filter: PluggedFilter = .any, top: Int? = nil) -> [BucketRow] {
    let b = Bucketer(tz: TimeZone(identifier: tz)!, grain: grain)
    return makeRows(rollup(samples: s, bucketer: b, filter: filter), top: top)
}

@Test func parsesIsoForms() {
    #expect(parseISO("2026-03-10T12:00:00Z") == 1773144000)
    #expect(parseISO("2026-03-10T17:30:00+05:30") == 1773144000)
    #expect(parseISO("2026-03-10T07:00:00.5-05:00") == 1773144000.5)
    #expect(parseISO("2026-03-10T12:00:00") == nil)
    #expect(parseISO("2026-13-10T12:00:00Z") == nil)
}

@Test func rejectsBadLines() {
    for line in ["nope", "[1]", #"{"t":"2026-03-10T12:00:00Z","app":"A","watts":-1,"plugged":true}"#,
                 #"{"t":"2026-03-10T12:00:00Z","app":"A","watts":1,"plugged":1}"#,
                 #"{"t":"2026-03-10T12:00:00Z","app":"A","plugged":true}"#] {
        if case .bad = parseLine(line) { continue }
        Issue.record("accepted \(line)")
    }
    if case .blank = parseLine("  ") {} else { Issue.record("blank") }
}

@Test func trapezoid() {
    let r = run([sample("2026-03-10T12:00:00Z", 0), sample("2026-03-10T12:00:04Z", 36),
                 sample("2026-03-10T12:00:08Z", 36), sample("2026-03-10T12:00:12Z", 36)])
    #expect(r.count == 1)
    #expect(r[0].apps == [AppRow(app: "A", wh: 0.1)])
}

@Test func gapRule() {
    let r = run([sample("2026-03-10T12:00:00Z", 36), sample("2026-03-10T12:00:10Z", 36),
                 sample("2026-03-10T12:00:21Z", 36)])
    #expect(r[0].totalWh == 0.1)
}

@Test func splitsAtHourWithInterpolation() {
    let r = run([sample("2026-03-10T11:59:54Z", 10), sample("2026-03-10T12:00:04Z", 30),
                 sample("2026-03-10T12:00:14Z", 30)], grain: .hour)
    #expect(r.map { $0.start } == ["2026-03-10T11:00:00+00:00", "2026-03-10T12:00:00+00:00"])
    #expect(r.map { $0.totalWh } == [0.027, 0.112])
}

@Test func springForwardHasNoTwoOClockHour() {
    let r = run([sample("2026-03-08T06:59:56Z", 20), sample("2026-03-08T07:00:04Z", 40)],
                tz: "America/New_York", grain: .hour)
    #expect(r.map { $0.start } == ["2026-03-08T01:00:00-05:00", "2026-03-08T03:00:00-04:00"])
    #expect(r.map { $0.totalWh } == [0.028, 0.039])
}

@Test func fallBackHasTwoOneOClockHours() {
    let r = run([sample("2026-11-01T05:59:56Z", 36), sample("2026-11-01T06:00:04Z", 36)],
                tz: "America/New_York", grain: .hour)
    #expect(r.map { $0.start } == ["2026-11-01T01:00:00-04:00", "2026-11-01T01:00:00-05:00"])
}

@Test func filterNeedsBothEndpoints() {
    let s = [sample("2026-03-10T12:00:00Z", 36, plugged: true), sample("2026-03-10T12:00:02Z", 36, plugged: true),
             sample("2026-03-10T12:00:04Z", 36, plugged: false)]
    #expect(run(s, filter: .plugged)[0].totalWh == 0.02)
    #expect(run(s, filter: .battery).isEmpty)
}
