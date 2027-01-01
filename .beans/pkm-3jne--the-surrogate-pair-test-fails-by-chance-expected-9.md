---
# pkm-3jne
title: 'The surrogate pair test fails by chance: expected 95 to be greater than 100'
status: scrapped
type: bug
priority: low
created_at: 2026-12-30T09:05:21Z
updated_at: 2027-01-01T10:24:51Z
---

"autocomplete queries, completions and slash commands" in `web/src/outline/surrogatePairs.props.test.ts` failed once in a unit run: `expected 95 to be greater than 100`. The test counts how many of its 600 random examples have the caret in the middle of a surrogate pair, and wants more than 100.

It is chance: over 200 repeats the count went from 100 to 156, with most near 135, and one of the 200 would have failed.

- [ ] Lower the bound to about half the lowest count, as the property suites do for their floors, or fix the seed
- [ ] Look for other counts in `*.props.test.ts` that stand as near to their bound

## Reasons for Scrapping

Merged into pkm-yzer, which has its text.
