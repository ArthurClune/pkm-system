# Contract: the backend

The rows a write leaves in the server-only tables, case by case.
`server/tests/props/model.py` is written from this file and never from the
code, and `test_ops_state.py` compares its rows with the database's, so a
change in behaviour edits the row here and the model together. Each
section's principle, and why it holds, is in [backend.md](../backend.md)
under the same section name; a reason that belongs to one row sits in that
row.

## Database

Every `block_rewrites` row carries the rewritten block's `uid`, and
`base_hash` and `after_hash`, the `text_hash` of the block's whole text
before and after the rewrite: one pair for all the rows one rewrite writes.

| Rewrite of a block | Rows | Reason |
|---|---|---|
| a rename that changed the block's text | one `retitle` row: `old_title` and `new_title` the page's titles | the step says how old a stale edit's text is. Nothing reads its titles: [the events](write-path.md#where-a-title-went) say where the link went |
| a merge that changed the block's text | the same row, `new_title` the target's title | |
| the same, the block linking the target's title already | the same one row | |
| a page delete whose unlink changed the block's text, after its copies were inlined | one `unlink` row: `old_title` the page's stored title, `new_title` `''` | the same |
| a page delete, the block holding a `((uid))` to a page block | one `inline` row per uid: `old_title` the uid, `new_title` the copied text | a stale edit's `((uid))` to the gone block gets the same copy |
| a page delete, the block doing both | both, under one hash pair | |
| an op whose text the server changed as it wrote it to the op's own block | one `retitle` row with both titles `''`, and one `inline` row per copy the walk's steps hold, whether or not the text has a `((uid))` to it (`stale_text.op_step`) | the renames and deletes say where a title went, and an older server reads empty titles as no change. The client's next edit can bring a `((uid))` back |
| any of these, the block having rows with the same `base_hash` and `after_hash` | the new rows, and the old ones go (`rewrite_log.write_steps`) | a stale edit sent again adds no rows |
| the same, by an op with too little of the batch's budget left to read the rows from that `base_hash` | the new rows, beside the old | the client's next edit needs them; a walk drops the old ones |

| `DELETE /api/page/{title}` | `page_deletions` | Reason |
|---|---|---|
| 200, a page that is no daily note | one row: the page's stored title, and `seq` the journal head once the page's row was removed: its tombstone's own `seq`, after its blocks' and before the sidebar entry's | a batch whose `seen_seq` is below it was made before the delete ([Stale batches](write-path.md#stale-batches)). A pull can stop at any journal row, and a device has the delete from this one on |
| 200, a daily note | no row | a daily note is re-made on demand, so "stays deleted" cannot hold for it |
| 404 or 409 | no row | nothing was deleted |

| `POST /api/page/{title}/rename` | `page_renames` | Reason |
|---|---|---|
| 200, `renamed`, whether or not a block's text changed | one row: `old_title` and `new_title` the page's stored titles before and after, `merged` 0, and `seq` the journal head once the page's row was retitled: that row's own `seq`, before the sidebar entry follows or any block is rewritten | |
| 200, `merged` | one row: `old_title` the source's title, `new_title` the target's, `merged` 1, and `seq` the journal head once the source's row was removed: its tombstone's own `seq`, before the sidebar entry follows | `merged` says a page had `new_title` already |
| any other status | no row | nothing was renamed |

The title migration leaves no `page_renames` row: it rotates the database
generation.

Each `block_rewrites` row also carries journal positions. `base_seq` is what
the titles in the text before the rewrite are as of, `after_seq` those in the
text after it, and `copy_seq` those in an `inline` row's copied text.

| Rows left by | `base_seq` | `after_seq` | `copy_seq` |
|---|---|---|---|
| a rename or merge | the journal head before the route's first write: for a merge, before the source's blocks move | its `page_renames` row's `seq`, though the block writes are journalled after it | NULL |
| a page delete | the journal head before its first write | its `page_deletions` row's `seq` | `after_seq` on an `inline` row, else NULL |
| a daily note's delete | the same | the journal head once the page's row was removed, before the sidebar entry's | the same |
| the title migration | the journal head before its first write | the journal head after its last | NULL |
| an op, in a batch with a `seen_seq` | how old its text was: that `seen_seq`, or the `base_seq` of its walk's first step where that is lower and a route or the same client wrote it, or it has an `own_base_seq`; for the same client, that one if it is lower still (`stale_text.text_age`) | the journal head as the batch began | on an `inline` row, what the copy had |
| a hashed edit, in a batch with no `seen_seq` | the `base_seq` of its walk's first step | the `after_seq` of its last | the same |
| an op that replaces a route's step, its own `base_seq` below that step's `after_seq` (`stale_text.in_place_of`) | that step's | the later of that step's and its own | the same |
| a server from before the columns | NULL | NULL | NULL |

`sent_by` is the batch's `client_id` on an op's rows, and NULL on a route's.
`own_base_seq` is what `base_seq` would have been on an op's that took a route's
instead, and NULL on any other. A later op that replaces those takes the
`base_seq` on, as it would a route's, and puts its own beside it: the block itself
held that text at that position, so a draft on it can be that old on any device.
The text that `sent_by` sent can be from before that position, and so can that
client's next edit in a batch with a `seen_seq`.
A walk passes over a row with no `base_seq`.
