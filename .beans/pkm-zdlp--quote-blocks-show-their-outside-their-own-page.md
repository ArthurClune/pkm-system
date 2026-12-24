---
# pkm-zdlp
title: Quote blocks show their > outside their own page
status: todo
type: bug
created_at: 2026-12-24T11:50:58Z
updated_at: 2026-12-24T11:50:58Z
---

A block starting with '> ' is drawn as a quote on its page and in a block reference. Elsewhere its text is tokenized whole, so the '> ' shows and there is no quote style.

Found by reading the code, not yet seen in the app: linked references (BacklinkGroupList), unlinked references (UnlinkedSection), query results (QueryResults), tables (PlainTable, roamTable, plainTable headerSegments, recordCells), the table of contents (tocEntries headingText), and the assistant panel.

BlockRef and TodoRow take the prefix off with quoteContent first. A shared way to render another block's text would stop the next surface missing it.

- [ ] Look at each surface in the app
- [ ] Linked and unlinked references and query results draw a quote as a quote
- [ ] Decide what a table cell and a table of contents entry should show
