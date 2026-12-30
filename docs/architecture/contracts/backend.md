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
| a rename that changed the block's text | one `retitle` row: `old_title` and `new_title` the page's titles | a stale edit replays it, so it cannot re-create the old page |
| a merge that changed the block's text | the same row, `new_title` the target's title | |
| the same, the block linking the target's title already | that row, and a `retitle` row with the target's title as both titles (`RewriteStep.kept`) | the block's own link to the target reads the same as the moved one from then on; a replay moves nothing for this row, but it tells [whose link a deleted title was](write-path.md#conflicts) |
| a page delete whose unlink changed the block's text, after its copies were inlined | one `unlink` row: `old_title` the page's stored title, `new_title` `''` | a stale edit replays it, so it cannot re-create the page |
| a page delete, the block holding a `((uid))` to a page block | one `inline` row per uid: `old_title` the uid, `new_title` the copied text | a stale edit's `((uid))` to the gone block gets the same copy |
| a page delete, the block doing both | both, under one hash pair | |
| an ops batch's stale unlink or replay | the chain of [contracts/write-path.md § Conflicts](write-path.md#conflicts): an `unlink` row per title the stale unlink made plain, then each replayed step's rows | |

| `DELETE /api/page/{title}` | `page_deletions` | Reason |
|---|---|---|
| 200, a page that is no daily note | one row: the page's stored title, and `seq` the journal head after the delete's own journal rows | a batch whose `seen_seq` is below it was made before the delete ([Stale batches](write-path.md#stale-batches)) |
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
| a daily note's delete | the same | the journal head after the delete's own journal rows | the same |
| the title migration | the journal head before its first write | the journal head after its last | NULL |
| an ops batch, or a server from before the columns | NULL | NULL | NULL |

`sent_by` is NULL on every row.
