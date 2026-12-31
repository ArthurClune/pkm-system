---
# pkm-hb95
title: The planner property test falls under a reach floor by chance
status: todo
type: bug
priority: normal
created_at: 2026-12-31T18:14:12Z
updated_at: 2026-12-31T18:14:12Z
---

`test_planner_props.py::test_batch_marks` failed once in a run of the server
property gate, with every assertion about marks holding:

    delete: after a move into it: 10 of 1056 examples, under the floor 0.013

The share swings widely from run to run. In 120 runs its lowest was .0142 and
its median .0455; an older tree gave .0167 and .045 over 120. None of those
fell under the floor, so it is rare, and it was not reproduced.

## To settle

- [ ] Why the share swings so much: does Hypothesis stay near one early
      example, or is the path only reached through a rare pair of ops
- [ ] Make the strategy draw a delete after a move into the block more evenly
- [ ] Measure the floor again after that. Do not just lower it
