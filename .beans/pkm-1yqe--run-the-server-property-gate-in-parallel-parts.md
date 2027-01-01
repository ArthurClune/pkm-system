---
# pkm-1yqe
title: Run the server property gate in parallel parts
status: todo
type: task
priority: normal
created_at: 2026-12-31T13:09:37Z
updated_at: 2026-12-31T13:09:37Z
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

- [ ] Split by file, or by test: `test_teeth.py` holds much of the time, so a
      split by file alone gains little
- [ ] The seed the gate prints must still repeat a failure on its own
- [ ] A reach floor is measured over one whole test, so no test may be split
- [ ] A time limit in a test must hold with the other parts running
- [ ] The number of parts leaves room for other sessions on the machine
