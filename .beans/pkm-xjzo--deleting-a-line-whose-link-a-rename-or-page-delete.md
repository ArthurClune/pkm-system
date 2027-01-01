---
# pkm-xjzo
title: Deleting a line whose link a rename or page delete changed keeps a needless copy
status: completed
type: bug
priority: normal
created_at: 2027-01-01T04:22:22Z
updated_at: 2027-01-01T20:07:32Z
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

- [x] Turn the pinned test round
- [x] The contract's paragraph, the model's `delete` and its tests, in the same
      commit

## Summary of Changes

Symptom: a line deleted offline, whose link a rename, merge or page delete had
changed since, turned up in the daily note under `[[conflict]] [[Page]] —
deleted while edited elsewhere`, though nobody else had typed.

Cause: `ops_core.delete_diverged` compared the delete's hash with the texts as
stored alone. Where that differs, the server now takes each block of the
subtree back to the text its device showed (`stale_text.steps_back`) and
compares once more (`ops_apply._server_alone_changed`). The one mix is: back
over every route's step after `seen_seq`, and over the client's own steps
whatever their age. A second mix settled 17 more
of 23,651 needless copies in random histories, so there is none.

A hash that matches then shows that the device had every word. Two doubts still
keep a copy: a step that copied a deleted block's text in, and a link whose
title a page has left by an event outside the block's steps, since another user
can have typed it in the same words (`stale_text.may_link_later_page`).

The rule, and the needless copies that remain, are in
docs/architecture/contracts/write-path.md § What a deleting device showed.
`props/test_deleted_offline.py` is its property, with teeth.
