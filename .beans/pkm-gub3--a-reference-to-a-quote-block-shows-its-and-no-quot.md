---
# pkm-gub3
title: A reference to a quote block shows its > and no quote style
status: completed
type: bug
priority: normal
created_at: 2026-12-24T11:44:03Z
updated_at: 2026-12-24T11:58:04Z
---

A block reference whose target starts with '> ' shows the '> ' as text and has no quote style. The same block on its own page is drawn as a quote.

Cause: BlockRef tokenizes the target's text whole. EditableBlockTree and TodoRow take the prefix off with quoteContent first.

- [x] A reference to a quote hides the prefix and looks like a quote
- [x] A reference to a quoted todo still shows its checkbox
- [x] Unit tests, and a screenshot in both themes


## Summary of Changes

BlockRef takes the prefix off with quoteContent before tokenizing and adds
`quote-ref`, styled like a quote block, with the reference marker kept
after the quote bar: without it a reference to a quote looks the same as the quote. Other views that tokenize raw block text still show the
prefix; they are unchanged here.
