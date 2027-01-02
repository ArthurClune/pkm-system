---
# pkm-r7jj
title: A device that has a pinned page's delete can have a new page of that title dropped
status: completed
type: bug
priority: low
created_at: 2027-01-01T03:29:35Z
updated_at: 2027-01-02T01:05:46Z
---

A page that is in the sidebar is deleted. A device whose pull stopped between
the journal rows of that delete has the delete, but the server still reads its
next batch as made before it. If the user makes a page of the same title there
on purpose, its `create_page` is dropped, and its lines go to the daily note as
`page_deleted`.

## Cause

`page_changes.delete_page_rows` deletes the blocks, the page's row and then the
sidebar entry, and each writes to the journal. `rewrite_log.record_deletion` runs
after all three, so `page_deletions.seq` is the sidebar entry's position. A pull
window is cut by its row limit, and can end at the page's row, one short of it.

A rename has no such gap: `record_rename` runs straight after the page's row,
before the sidebar entry follows.

Shown through the endpoint: with a batch whose `seen_seq` is the head after such
a delete, the page is made and holds the line. With one less, the page is not
made and the line is in the daily note. Not seen in use.

## A fix

- [x] Record the delete's event between the page's row and the sidebar entry's
- [x] The `page_deletions` row in `docs/architecture/contracts/backend.md`, with
      `props/model.py`
- [x] A test with a `seen_seq` at the page's own tombstone


## Summary of Changes

Symptom: a page in the sidebar is deleted, and a device whose pull stopped at the page's own journal row makes a page of that title. The page is not made, and its line is in the daily note under `[[conflict]]`, skipped as `page_deleted`.

Cause: the delete's event was recorded after the sidebar entry's row, so its position was one past the page's tombstone.

Fix: `delete_page_unlinking` records the event straight after the page's row goes, and removes the sidebar entry after that, as a rename does. A daily note's delete records no event, and its steps now end at the page's row too. The rule is in docs/architecture/write-path.md, Stale batches, and the rows in contracts/backend.md.

`props/test_cut_pull.py` stops a real pull at any row of a delete, rename or merge: the device makes the page exactly when the feed had told it that the title was free. Two mutants, an event one row late and one row early, fail it.

Left, and stated in contracts/write-path.md, Stale batches: the feed ships a page's tombstone from any row of the page. A pull that stops between an older row of the page and its delete has the delete, with a seen_seq below it. The outcome is the same as the symptom above, and the lines are kept in the daily note.
