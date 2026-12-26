---
# pkm-y629
title: A reach floor in test_unlink_walk_matches_the_recursive_walk is missed now and then
status: completed
type: bug
priority: low
created_at: 2026-12-24T11:06:30Z
updated_at: 2026-12-26T20:33:59Z
---

`server/tests/test_bracket_walk_equivalence.py` failed once in a full run and passed three times alone, with nothing near it changed:

    matched a tag in an opened run: 19 of 500 cases, under the floor 0.038

The floor needs more than 19 of 500. Measure the share again over many unseeded runs (`PKM_FLOOR_LOG`) and set the floor to half the lowest, or give the generator more weight on a tag inside an opened run.

The next full run missed another, in `test_no_500_request_props.py::test_hostile_writes_leave_every_read_serialisable`, which also passed three times alone:

    input: NUL: 2 of 475 requests, under the floor 0.011

Five events is too few for a floor, as the note on `with_floors` in `server/tests/hostile.py` says.

## Summary of Changes

Symptom: two reach floors failed now and then with nothing wrong: "matched a
tag in an opened run: 19 of 500 cases, under the floor 0.038" and "input: NUL:
2 of 475 requests, under the floor 0.011".

Cause: both labels were rare in the draws, and a rare label's share has a
heavy tail.

Fix: the generators draw both cases more often, and every floor of the two
tests is set again as half the lowest share over unseeded runs of the new
generator.

- `_unlink_cases` puts an opened run with a tag on either side of a child run
  before a quarter of the texts whose targets a tag can spell. Over 80 runs
  the label was reached 57 times at least and 95 at the median (before: 25
  and 55 over 40 runs), so its floor is 0.057. A walk that does not come back
  to a run after its child is caught at once.
- One JSON body in four of `test_hostile_writes_leave_every_read_serialisable`
  has a NUL or a very long run spliced into a title or text. "input: very
  long" is steered too because its floor asked for only six events. Over 60
  runs NUL was reached 33 times at least and 88 at the median (before: 22 and
  50 over 40 runs), floor 0.03; very long 58 and 86, floor 0.049.
