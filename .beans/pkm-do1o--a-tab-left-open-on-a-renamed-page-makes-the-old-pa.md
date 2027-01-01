---
# pkm-do1o
title: A tab left open on a renamed page makes the old page again when a line is added
status: in-progress
type: bug
priority: normal
created_at: 2027-01-01T03:29:35Z
updated_at: 2027-01-01T10:40:11Z
---

A tab stays on `/page/<old title>` after another device renames the page. It
still shows the old title and the page's lines, though it has pulled the rename.
A new line typed there makes a page of the old title, holding that line alone.

## Steps

1. Open a page with one line in a tab.
2. Rename the page from somewhere else. The tab pulls the change at once
   (`GET /api/sync/changes`), and looks as before.
3. Type in the line that is there. This is right: the edit names the block, so it
   lands on the renamed page, and no page is made.
4. Press Enter and type a second line.

The server now has the old title again, with the second line on it. The first
line goes from the tab, and is on the renamed page.

Expected: the tab shows the page under its new title, or the line goes there.

## Cause

The record of renames does not help, and should not. The batch's `seen_seq` is
from after the rename, so the old title means a new page to the server
(`docs/architecture/write-path.md`, Where a title went). The tab is what has not
followed: an ordinary pull makes no page view read again
(`docs/architecture/sync-and-offline.md`, When views refetch), so its new lines
carry the title it was opened with.

The same happens without the record of renames. pkm-7v8l was scrapped for a
device that had not seen the rename; here the device has.

## Not checked

- a page deleted, and not renamed, under an open tab
- a page in the sidebar panel, or the journal, in place of a page view
