---
# pkm-gsd8
title: 'validateOutlineFocus''s caret test can fail by chance: midPair: expected 8 to be greater than 8'
status: scrapped
type: bug
priority: low
created_at: 2026-12-27T21:31:17Z
updated_at: 2027-01-01T10:24:51Z
parent: pkm-1aqj
---

`src/outline/validateOutlineFocus.props.test.ts` failed once in a full `pnpm test:unit` run:

`AssertionError: midPair: expected 8 to be greater than 8`

The test counts how many of its 500 random examples reach each case, and wants more than 8 that put the caret inside a surrogate pair. That run drew exactly 8. The file run alone afterwards passed 60 times out of 60, so it is rare. The floor was set from 26 runs, whose lowest count was 17.

- [ ] Make the case common enough to count on, or run more examples; do not only lower the floor

## Reasons for Scrapping

Merged into pkm-yzer, which has its text.
