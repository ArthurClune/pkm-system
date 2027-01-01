---
# pkm-umek
title: test_the_lazy_plan_equals_the_eager_one can miss its own floor for work refusals
status: scrapped
type: bug
priority: normal
created_at: 2026-12-27T03:30:30Z
updated_at: 2027-01-01T10:24:51Z
---

`server/tests/test_unlink_plan_oracle.py::test_the_lazy_plan_equals_the_eager_one` fails now and then with `AssertionError: ('work', 18, 2000)`. Its two planners agree. The run drew too few graphs that reach the work refusal, whose floor is a share of 0.01.

Seen once in 150 unseeded runs of the file alone, and once in a run with other tests.

Raise how often the generator reaches that refusal, or measure the floor again over many runs. Do not drop it: without the shape the planners could differ there unseen.

## Reasons for Scrapping

Merged into pkm-yzer, which has its text.
