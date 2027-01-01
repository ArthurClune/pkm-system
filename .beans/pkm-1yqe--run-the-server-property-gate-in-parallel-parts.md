---
# pkm-1yqe
title: Run the server property gate in parallel parts
status: completed
type: task
priority: normal
created_at: 2026-12-31T13:09:37Z
updated_at: 2027-01-01T11:20:03Z
---

`proptest/check.sh server` runs every suite in one process, one test after
another. Most of its time goes on a few tests that do not depend on each other:
the teeth in `server/tests/props/test_teeth.py`, and the state machine and
`typed_back` in `test_ops_state.py`. One run can take longer than the longest
foreground command an agent may use, so agents run the files by hand in parts
and have to say so.

## Aim

One command runs the whole gate in parts, side by side, and gives one result.

## To settle

- [x] Split by file, or by test: `test_teeth.py` holds much of the time, so a
      split by file alone gains little. By test: each runs in its own process
- [x] The seed the gate prints must still repeat a failure on its own
- [x] A reach floor is measured over one whole test, so no test may be split
- [x] A time limit in a test must hold with the other parts running: no server
      property has one
- [x] The number of parts leaves room for other sessions on the machine: four
      tests at once by default, `--jobs N` to change it

## Summary of Changes

Symptom: `proptest/check.sh server` took from 8 to 14 minutes, depending on the
seed, and could pass the longest foreground command an agent may use. A reach
floor that failed ("under the floor") named no seed to repeat it with.

Cause: one pytest process ran every property test, one after another.

- The gate collects the tests and runs each in a process of its own, four at
  once. A run now takes as long as its longest test, `test_ops`, about 3
  minutes. With one seed: 494 s before, 174 s after.
- There is no split to plan, so no timings are stored. A new test needs no
  upkeep.
- The gate draws a seed when none is given and passes it to every test. For
  each failure it prints the test's whole output and the command that repeats it
  alone (`--seed N --test ID`).
- A test counts as passed only when pytest reported that test passed. A
  failure, a skip, an expected failure, an early exit with code 0 and a kill
  each fail the run.
- No test outlives the gate: Ctrl-C, SIGTERM and SIGKILL to it, or to the
  `uv run` above it, stop the tests too.
- `auto` used to take the larger of the two sides' exit codes, so a web run
  killed by a signal (a negative code) read as a pass. It fails now.

The rules are in `docs/architecture/checks.md`, Property gate.
