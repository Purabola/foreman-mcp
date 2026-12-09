# SPEC.md (fixture)

A tiny stand-in for the Ballast specification, only used by harness tests.

The daemon holds a battery level near a target. The CLI reports the status.
The daemon should handle a missing device, a corrupt state file and a slow
reply without crashing.

This file is deliberately small; the real specification is written separately.
