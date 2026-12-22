---
# pkm-ycuo
title: toc lists a blank numbered row for a heading with no text
status: completed
type: bug
priority: normal
created_at: 2026-12-22T16:50:15Z
updated_at: 2026-12-22T16:53:36Z
---

A {{toc}} shows an empty numbered row (a number with nothing beside it) where a block with a heading level has no heading prose: a block that is only a code fence, or an empty heading.

Cause: `headingText` gives `""` for block-level segments, and `tocEntries` listed the entry regardless.

- [x] Failing unit tests
- [x] Leave text-less headings out of the toc, keeping headings nested under them
- [x] pnpm verify

## Summary of Changes

`tocEntries` lists a heading only when `headingText` is non-empty. A text-less heading is walked through like a plain block, so headings under it list at its place. The rule is stated on `tocEntries`; no architecture doc described the listing rule, so none changed.
