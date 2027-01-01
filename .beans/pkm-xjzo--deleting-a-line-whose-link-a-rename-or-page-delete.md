---
# pkm-xjzo
title: Deleting a line whose link a rename or page delete changed keeps a needless copy
status: todo
type: bug
priority: normal
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-01T17:59:45Z
---

A line is deleted on one device. If the server had changed its text since that
device read it, the delete keeps a copy under `[[conflict]] [[Page]] — deleted
while edited elsewhere` in the daily note, though nobody else typed. No words
are lost.

## Steps

1. Page Home has a line `[[Pp]] x`. A device syncs and goes offline.
2. Elsewhere, Pp is renamed Qq.
3. Offline, the device makes the line `[[Pp]] a` on Home, then selects it and
   deletes it. It syncs.

The `create` lands as `[[Qq]] a`. The `delete`'s `base_subtree_hash` is of
`[[Pp]] a`, so it reads as diverged, and `[[Qq]] a` lands in the daily note.
Expected: the line goes and nothing lands.

The same happens

- to a line edited offline, then deleted
- to a line that was there before the rename, deleted by a device that has not
  heard of it: no offline edit is needed
- where the page was deleted and not renamed
- where Backspace joins an offline line to the one above, which deletes it
- where only a child of the deleted block was changed: the whole subtree lands

An emptied line leaves no copy, since an empty text has no link to move. Nor
does an undo of the create (`copy_unless`).

Before the record of renames a line made offline was stored as sent, so its
delete matched, and the old page was made again. The other cases are older.

## Cause

`ops_core.delete_diverged` compares the hash with the texts as they are stored,
and asks neither the events nor the block's steps (`block_rewrites`). The rule
is in docs/architecture/contracts/write-path.md, The step an op leaves, under
the `delete` table.
`test_a_guarded_delete_keeps_a_copy_where_the_server_moved_a_link`
(test_renamed_page_ops.py) pins the cases.

## A fix

No change to the wire. `subtree_hash` is over each block's `text_hash`, so the
server can also accept the hash with a block's text replaced by a `base_hash`
whose steps lead to the text the block holds. A rough try of that ended every
case above, and still kept a copy where someone had typed since.

Two things a real one has to settle:

- The hash is one for the whole subtree and does not say which block differs.
  Trying every mix of the blocks' earlier texts grows too fast. One mix per
  moment (each block as it was before the events after `seen_seq`, or as this
  client sent it) may be enough.
- The steps are found from the text they start at, and here they are needed
  from the text they end at. A block can hold a great many rows, so the read
  has to be charged to the batch's history budget.

- [ ] Turn the pinned test round
- [ ] The contract's paragraph, the model's `delete` and its tests, in the same
      commit
