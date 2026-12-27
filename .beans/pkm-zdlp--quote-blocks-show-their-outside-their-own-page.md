---
# pkm-zdlp
title: Quote blocks show their > outside their own page
status: completed
type: bug
priority: normal
created_at: 2026-12-24T11:50:58Z
updated_at: 2026-12-26T23:16:35Z
---

A block starting with '> ' is drawn as a quote on its page and in a block reference. Elsewhere its text is tokenized whole, so the '> ' shows and there is no quote style.

Found by reading the code, not yet seen in the app: linked references (BacklinkGroupList), unlinked references (UnlinkedSection), query results (QueryResults), tables (PlainTable, roamTable, plainTable headerSegments, recordCells), the table of contents (tocEntries headingText), and the assistant panel.

BlockRef and TodoRow take the prefix off with quoteContent first. A shared way to render another block's text would stop the next surface missing it.

- [x] Look at each surface in the app
- [x] Linked and unlinked references and query results draw a quote as a quote
- [x] Decide what a table cell and a table of contents entry should show


## Summary of Changes

Symptom: a block starting with `> ` showed the raw `> ` and no quote style in linked and unlinked references, query results (all three views), plain tables (cells and header), the table of contents and assistant replies. Also seen in the app and not listed above: Current Work's daily lines, the Files page's references, the block references popover, search results and breadcrumbs. A quoted todo showed its whole marker as text there (`> {{TODO | due: …}}`).

Cause: each surface tokenized the stored text itself, and only the outline row, BlockRef and the todo lists took the prefix off first.

Fix: `tokenizeBlock` returns one `quote` segment around a quoted block's content, so every surface that draws segments draws the quote, and the exhaustive switches (contents list, table header) do not compile without a case for it.

Decided:
- A table cell, a table header and a contents entry draw the quote (Arthur), in a compact form that keeps the row's height.
- An attribute's value keeps its `>` (`Accuracy:: > 90%`), as on its page: only the start of a block makes a quote.
- An assistant reply is cut at its quote lines first, or one that opens with a quote would be a quote to its end. A `> ` inside a code fence or a `$$` formula is not a quote; while the reply streams, that holds for one still open too.
- A table sorts a quoted cell by its words, since the `>` that put it first no longer shows, and an empty one with the blanks. An attribute's value sorts with its `>`, which does show.

The rule is in docs/architecture/frontend-rendering.md, "Quotes"; the look in styling.md, "Layout invariants".
