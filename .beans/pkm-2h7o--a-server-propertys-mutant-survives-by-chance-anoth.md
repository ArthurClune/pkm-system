---
# pkm-2h7o
title: 'A server property''s mutant survives by chance: another client''s words'
status: scrapped
type: bug
priority: low
created_at: 2026-12-30T09:05:21Z
updated_at: 2027-01-01T10:24:51Z
---

`test_ops_notes_another_clients_words` in `server/tests/props/test_teeth.py` failed once in a gate run with "mutant survived". Its 600 random examples had not reached the case that the mutant breaks. Repeats of the same test caught the mutant 48 times out of 48, most of them in under a minute and the slowest after 227 s; all 600 examples take about 320 s.

It is chance and not one change: with 60 examples and the seeds 1 to 20 (`--hypothesis-seed`), the mutant survived 9 times, for the same seeds on two versions of the tree.

A passing run can take over three minutes, so more examples would make the gate slower. The test needs the case to come up more often. `test_ops_asks_about_every_block_that_goes` had the same trouble, and the machine now builds its case itself in some steps.

- [ ] Have the machine build the case: one client's block, another client's words in it, then an undo or redo that deletes it
- [ ] Give it a floor
- [ ] With 60 examples and the seeds 1 to 20 the mutant is caught each time

## Reasons for Scrapping

Merged into pkm-yzer, which has its text.
