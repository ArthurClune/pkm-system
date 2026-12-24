---
# pkm-xigu
title: test_turn_phase can miss its floor for a user stop after the turn closed
status: todo
type: bug
priority: low
created_at: 2026-12-24T01:11:03Z
updated_at: 2026-12-24T01:11:03Z
---

## Symptom

`proptest/check.sh server` failed once with nothing wrong in the product:

`AssertionError: user stop after_ack (turn closed): 5 of 1585 examples, under the floor 0.004`

Four unseeded runs right after it, on the same tree, all passed. They reached the label 69, 27, 19 and 38 times in about 1,600 examples each.

## Cause

The label's share is heavy-tailed, as the note on `with_floors` in `server/tests/hostile.py` says shares can be. The floor asks for more than six events, and that note gives no floor to a label whose lowest count is that small, since half of so few is noise.

## Checklist

- [ ] Draw a user stop after the turn closed more often in `server/tests/props/test_assistant_turn_props.py`, or drop the label's floor and leave it an `event`
- [ ] If the generator changes, set the suite's floors again from 30 unseeded runs
- [ ] Check the suite's other floors that ask for ten events or fewer
