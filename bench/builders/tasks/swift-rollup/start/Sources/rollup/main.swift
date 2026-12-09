import Foundation

// Stub. Replace with the real CLI (see spec.md).
let usage = """
usage: rollup [--tz <IANA>] [--by hour|day] [--top N] [--plugged | --battery] [--json] <file|->
"""
FileHandle.standardError.write(Data((usage + "\n").utf8))
exit(2)
