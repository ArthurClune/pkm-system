---
# pkm-r7jj
title: A device that has a pinned page's delete can have a new page of that title dropped
status: todo
type: bug
priority: low
created_at: 2027-01-01T03:29:35Z
updated_at: 2027-01-01T03:30:03Z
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

- [ ] Record the delete's event between the page's row and the sidebar entry's
- [ ] The `page_deletions` row in `docs/architecture/contracts/backend.md`, with
      `props/model.py`
- [ ] A test with a `seen_seq` at the page's own tombstone
