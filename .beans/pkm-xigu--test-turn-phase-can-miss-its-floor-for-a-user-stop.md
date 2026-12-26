---
# pkm-xigu
title: test_turn_phase can miss its floor for a user stop after the turn closed
status: completed
type: bug
priority: low
created_at: 2026-12-24T01:11:03Z
updated_at: 2026-12-26T21:13:32Z
---

## Symptom

`proptest/check.sh server` failed once with nothing wrong in the product:

`AssertionError: user stop after_ack (turn closed): 5 of 1585 examples, under the floor 0.004`

Four unseeded runs right after it, on the same tree, all passed. They reached the label 69, 27, 19 and 38 times in about 1,600 examples each.

## Cause

The label's share is heavy-tailed, as the note on `with_floors` in `server/tests/hostile.py` says shares can be. The floor asks for more than six events, and that note gives no floor to a label whose lowest count is that small, since half of so few is noise.

## Checklist

- [x] Draw a user stop after the turn closed more often in `server/tests/props/test_assistant_turn_props.py`, or drop the label's floor and leave it an `event`
- [x] If the generator changes, set the suite's floors again from 30 unseeded runs
- [x] Check the suite's other floors that ask for ten events or fewer

## Summary of Changes

Symptom: `test_turn_phase` failed now and then with nothing wrong in the
product: "user stop after_ack (turn closed): 5 of 1585 examples, under the
floor 0.004". One of 30 runs of the old generator missed the same floor of
"disconnect stop before_ack (turn closed)" with 6 of 1554.

Cause: a stop landing as the turn finishes was a flag of the `stop` rule that
most draws threw away, so each "(turn closed)" label had a handful of events.

Fix: it is a rule of its own, `stop_as_the_turn_finishes`. Over 70 runs "user
stop after_ack (turn closed)" was reached 107 times at least and 156 at the
median (before: 13 and 32 over 30 runs), and all six "(turn closed)" labels
now have a floor. Every floor of the suite is set again from those 70 runs.

A label reached fewer than twenty times in some run has no floor now, since
its floor would ask for ten events or fewer. Three lost theirs and stay
events: "send after: stop after_ack" (lowest 16), "split stall unacked" (15)
and "split stall never" (11).
