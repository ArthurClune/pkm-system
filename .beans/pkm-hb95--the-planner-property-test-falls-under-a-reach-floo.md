---
# pkm-hb95
title: Two property tests fall under a reach floor by chance
status: scrapped
type: bug
priority: normal
created_at: 2026-12-31T18:14:12Z
updated_at: 2027-01-01T10:24:51Z
---

Two suites of the server property gate have each failed once on a reach floor,
with every assertion of the property itself holding:

    test_planner_props.py::test_batch_marks
    delete: after a move into it: 10 of 1056 examples, under the floor 0.013

    test_ops_state.py::test_ops
    delete page blocker: used_as_attribute: 22 of 428 examples, under the
    floor 0.063

The share of one label swings widely from run to run. Neither failure was
reproduced.

| Label | Runs | Lowest | Median | The failing run |
|---|---|---|---|---|
| after a move into it | 120 | .0142 | .0455 | .0095 |
| the same, an older tree | 120 | .0167 | .045 | |
| used_as_attribute | 52 | .195 | .379 | .051 |
| the same, an older tree | 6 | .270 | .508 | |

The second floor is back at .049, which that run would have passed by one or two
examples. Other labels of `test_ops` swing as much: in 52 runs "reuse" went from
1.03 to a median of 2.50.

## To settle

- [ ] Why the share swings so much: does Hypothesis stay near one early
      example, or is the path only reached through a rare pair of ops
- [ ] Make the strategies draw these two paths more evenly: a delete after a move
      into the block, and a page delete blocked by a page used as an attribute
- [ ] Measure the floors again after that. Do not just lower them

## Reasons for Scrapping

Merged into pkm-yzer, which has its text.
