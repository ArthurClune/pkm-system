---
# pkm-yg1r
title: A tab shows a page deleted elsewhere as though it were there
status: todo
type: bug
priority: deferred
created_at: 2027-01-01T13:24:45Z
updated_at: 2027-01-02T09:50:51Z
---

A page deleted on another device stays on screen in a tab that has it open, as though nothing had happened. A line typed in it then makes the page again, with that line alone, and an edit to a line that was there goes under a [[conflict]] note on today's journal.

A page that is renamed or merged elsewhere takes the tab along (docs/architecture/frontend-editor.md, A page renamed elsewhere). The same record of pages (`web/src/sync/pageMoves.ts`) sees the delete, and does nothing with it.

- [ ] Decide what the tab shows: a notice over the page as it was, or the "not found" a fresh load gives
- [ ] Keep what is being typed

Deferred by Arthur on 2027-01-02.
