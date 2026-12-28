# The server knows whose words a block holds

Direction agreed by Arthur on 2026-12-28; the details below are for his
approval. Fixes pkm-eca8 and most of pkm-ppws. Came out of the sync design
review (pkm-xqld).

## Intent

An undo of a new line, or a redo of a delete, removes a whole block. If
another device wrote in it, the server must keep a copy on the daily note.
Only the server makes copies, but it is not told whose words are whose. So the
tab keeps its own record of the texts it wrote and hashes the delete as if the
block held those. The record is a guess at what the server has, and pkm-eca8
is a case where it is wrong and words are lost.

The server gets every write, with the `client_id` of the tab that made it. It
should keep that, and judge the delete itself.

## Goals

- An undo or redo never takes another device's words without a copy, whatever
  the order in which the writes arrive, online or offline.
- The tab holds no record of who wrote what.

## Non-goals

- Naming the page in a delete. With this it is not needed.
- Ordinary deletes. They keep `base_subtree_hash` as it is.
- pkm-27ze (an older block joined into a new line) and pkm-f7hi (two copies of
  the same words).
- Showing the user who wrote a block.

## The record

A server-only table, not replicated, one row per block:

| Column | Holds |
|---|---|
| `uid` | the block; the row outlives it |
| `made_by` | the client that first created it, while no other has written its text |
| `placed_by` | the client that last created it, while no other has written its text since |

| Event | `made_by` | `placed_by` |
|---|---|---|
| Create, no row yet | the client | the client |
| Create, row there (an undo or redo puts it back) | kept if it is this client, else null | the client |
| `update_text` by a client that changes the text | kept if it is this client, else null | the same |
| A page delete copies the text of a `((ref))` into the block | null | null |
| Any other rewrite by the server: a rename, a page or asset delete | kept | kept |
| Move, heading, view, collapse | kept | kept |
| The block is deleted, by any route | kept; a block with no row gets one with both null | the same |
| An op that is skipped, or a batch that is refused | kept | kept |

The delete's row comes from a trigger, so that page deletes and journal cleanup
are covered too. Without it, putting back a block that is older than the table
would look like making a new one.

The text that a page delete copies in can be another device's, and its own block
is gone. So the block counts as shared from then on, and a copy is kept.

A block with no row is nobody's. That is every block from before the table, and
the answer for those is a copy, as now.

## The op

`delete` gains one optional field, `copy_unless`, set only by a replay:

| Value | Sent by | The server keeps a copy unless, for every block that goes |
|---|---|---|
| `made_here` | the undo of a create | `made_by` is the batch's client |
| `placed_here` | the redo of a delete | `placed_by` is the batch's client |

The copy is of all that goes, as now. The field takes the place of
`base_subtree_hash` on these deletes, and neither the tab nor the replica's
worker fills that in beside it. `_canonical_op` leaves the field out while it
is unset, so every stored batch keeps its hash.

## pkm-eca8 with this

"tea" was put back by this tab, so `placed_by` is this tab. "milk" was made
under it by the other device, so its `placed_by` is not. The redo of tea's
delete finds "milk" and keeps a copy, wherever the two are by then. The refused
redo changes nothing on the server, so nothing has to be taken back.

## What goes

- `outline/ownText.ts` and `outline/ownWrites.ts`, with `retitled`, the
  TypeScript copy of the server's rename and unlink.
- `stampOwnDeletes`, `asReplay` and `NoticeUndo.replays`, and the calls from
  the page title, the top bar, the lists and the query cells.
- The two tables on own texts in the editor contract. The rules above go in the
  write-path contract, in one place.

## What changes for the user

- pkm-eca8: a copy is kept.
- Fewer copies that nobody needs: after a file or a page that the line links was
  deleted, after a child was moved away, after a refused write. The copy after a
  `((ref))` in the line was replaced by its text stays.
- One more in a rare case: another device changes a line and changes it back.
  The tab knew the text as its own. The server counts the line as shared.

## Cost

- One row per block made or deleted from now on. Not pruned at first: a pruned
  row of a deleted block would make its return look new.
- One read more per text write, folded into the read of the block, and one
  write when a second client first writes to a block. The perf gate counts
  queries, so its baseline may move; the table goes to Arthur if it does.

## Tests

- The steps of pkm-eca8 at the server, failing first, then each row of the
  record's table.
- The server's ops property gets the record in its model, with a floor for a
  replayed delete that takes another client's words.
- The undo property's server applies the same rules. A shared fixture holds
  them to the server's. A scene reaches pkm-eca8 in a normal run, with a floor
  and a mutant, and the exemptions for needless copies come out.
- The unit tests of undo deletes that state an outcome stay. Those that state a
  hash go.

## Order

1. Server: the table, the rules, the op field. Nothing sends it yet.
2. Web: replays send it, and the record goes.

One branch, two commits that each pass the gates.
