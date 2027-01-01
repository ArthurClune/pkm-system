---
# pkm-do1o
title: A tab left open on a renamed page makes the old page again when a line is added
status: completed
type: bug
priority: normal
created_at: 2027-01-01T03:29:35Z
updated_at: 2027-01-01T13:45:39Z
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


## Summary of Changes

**Symptom.** A tab left open on a page that was renamed on another device kept the old title, and the next new line made a page of the old title holding that line alone. Cmd-Z of an edit made before the rename did the same.

**Cause.** The tab pulled the rename into its replica, which moved on the `seen_seq` its batches carry, and nothing told the open page. An old title with a new `seen_seq` means a new page to the server.

**Fix.** The tab keeps a record of the pages it has read, by id and `created_at`, and folds each window of the changes feed into it before the replica's worker has the window. What it has of a page that moved goes to the new title in one synchronous step: waiting writes, the undo history, the open view with its caret and scroll offset, and side panels. The view leaves once no draft is open and no write of the tab is out. A merge is followed too. A tab with no replica reads the feed for this alone. A rename made in the tab takes the same way, and replaces the address.

**Found on the way, and fixed.** A read of the old title before the feed's word of the rename took the outline away with "not found", and the caret with it. An undo waiting for this tab's own write read the page under its old title.

**Rule.** docs/architecture/frontend-editor.md, A page renamed elsewhere; its cases are in the contract of the same name.

**Checks.** `sync/pageMoves.prop.ts` with its teeth, renames in `outline/undo.prop.ts`, and `e2e/open-tab-rename.spec.ts`.

**Left.** A page deleted elsewhere (pkm-yg1r); lists and old addresses (pkm-3690). In a tab with no replica, a line sent between the rename and the feed's word of it still makes the old page again, since its batches carry no `seen_seq`. The Undo of a todo ticked before the rename writes the right block, but a page that is open shows the old tick until it is read again.
