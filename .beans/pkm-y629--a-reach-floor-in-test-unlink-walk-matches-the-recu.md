---
# pkm-y629
title: A reach floor in test_unlink_walk_matches_the_recursive_walk is missed now and then
status: todo
type: bug
priority: low
created_at: 2026-12-24T11:06:30Z
updated_at: 2026-12-24T11:06:30Z
---

`server/tests/test_bracket_walk_equivalence.py` failed once in a full run and passed three times alone, with nothing near it changed:

    matched a tag in an opened run: 19 of 500 cases, under the floor 0.038

The floor needs more than 19 of 500. Measure the share again over many unseeded runs (`PKM_FLOOR_LOG`) and set the floor to half the lowest, or give the generator more weight on a tag inside an opened run.
