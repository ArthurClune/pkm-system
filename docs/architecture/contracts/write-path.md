# Contract: the write path

What `POST /api/ops`, `DELETE /api/page/{title}` and
`POST /api/page/{title}/rename` do, case by case.
`server/tests/props/model.py` is written from this file and never from the
code, so a change in behaviour edits the row here and the model together.
The fake server of the web's undo tests and properties
(`web/src/test-authors.ts`) is written from [Block authors](#block-authors).
Each section's principle, and why it holds, is in
[write-path.md](../write-path.md) under the same section name; a reason that
belongs to one row sits in that row.

## Ops

| Op, situation | Outcome | Reason |
|---|---|---|
| any op in the batch is a 400 | nothing in the batch is written: `post_ops` applies it inside one `write_txn`, which a raise rolls back | a client keeps or [discards](../sync-recovery.md#a-batch-the-server-rejects) a batch whole |
| top-level `create` | lands on `page_title`'s page, created if absent (`ops_apply._resolve_page`). In a [stale batch](#stale-batches), that is the page the title [went to](#where-a-title-went) | with no parent, the op names the page |
| `create` under a live parent | see [Concurrent structure edits](#concurrent-structure-edits) | |
| `create`, any | the block stores the op's `text` (as [Stale batches](#stale-batches) leaves it), `heading` and `view_type`, with `collapsed` false (`plan_op`'s `InsertBlock`; `ops_apply._execute` inserts `collapsed` 0) | one op makes the block as the client drew it; collapse is view state |
| top-level `move` with a `page_title` | as a top-level `create` | |
| top-level `move` without a `page_title` | stays on its page | `MoveOp.page_title` absent means the current page |
| `move` that changes the block's page | the block and every descendant take the new page (`SetPageId` over the subtree) | a child sits on its parent's page |
| `delete` | removes the block and every descendant | |
| `set_heading`, `set_view_type`, `set_collapsed` | sets that one field | |
| `create_page`, page absent | creates the page, empty | |
| `create_page`, page exists, under this title or the one it [went to](#where-a-title-went) | nothing changes; not an error | an empty page made offline has only this op to carry its title, and a retry sends it again (`CreatePageOp`) |
| a blank `page_title` (`is_blank_title`) that a `create`, `create_page` or `move` resolves | resolves to `UNTITLED_PAGE_TITLE`, one page for every blank title; never a 400 | `min_length=1` lets a whitespace-only title through, and a 400 would lose the rest of an offline client's batch |
| text a write stores: an op's, brought up to date, or a conflict entry's | each `[[T]]`, `#T` and leading `T::` ref creates page T if absent (`ReindexRefs`, `store.index_ref`); a blank, refused or over-long title creates none | a `refs` row points at a page row |

## Planning

### Ordering

| Situation | Outcome |
|---|---|
| an insert or move lands at `order_idx` k | `ShiftSiblings` bumps every sibling (same page, same parent) at or above k by one |
| a move onto its own slot | every later sibling is still bumped, because `ShiftSiblings` cannot tell staying put from moving there |
| gaps left by a delete or a move away | never renumbered |

## Conflicts

A conflict entry lands on the daily page of the batch's `now_ms`. A second
conflict on a block the same day appends under the same header.

| Case | Header text |
|---|---|
| Block exists, hash mismatch | `` [[conflict]] [[Page]] — overwritten by ((uid)) `` |
| Block gone, hint names an existing page, by the title it [went to](#where-a-title-went) | `` [[conflict]] [[Page]] — edit to a block the server no longer has `` |
| Block gone, hint names no current page, or one that is `gone`, though another page has the title now. `Page` is the title as sent | `` [[conflict]] `Page` (page not found) — edit to a block the server no longer has `` |
| Block gone, hint missing, blank or [refused](../titles-and-refs.md#refused-titles) | `` [[conflict]] (page unknown) — edit to a block the server no longer has `` |
| Block exists, move target gone or inside it, or an `over_limit` edit | `` [[conflict]] [[Page]] — ((uid)) `` |
| Guarded `delete` whose subtree changed, and not [by the server alone](#what-a-deleting-device-showed), or an undo's or redo's (`copy_unless`) that takes another client's words | `` [[conflict]] [[Page]] — deleted while edited elsewhere `` |
| Any of these, when the page's name would put the header past a [text limit](#work-bounds-under-the-write-lock) | the name replaced by `(page title too long)` (`LONG_TITLE_LABEL`) |

A page that exists is named by its stored title, never the hint's spelling
(`conflict_notes.existing_page_label`).

A hashed `update_text` on a live block is first brought up to date. Its
[walk](#the-walk) leads from `base_text_hash` through the server's own rewrites
of the block, and says [how old its text is](#how-old-a-text-is). Its links and
`((ref))`s are then [moved](#links-in-a-stale-batch) by the events since
(`stale_text.land_text`). `stale_text.classify_text_edit` sorts what that
makes, checking in this order:

| Situation | Outcome |
|---|---|
| The walk reached rows too costly to read (`Walk.blind`) | `over_limit`: the block keeps its text; the edit lands under a conflict header [with every link made plain](#work-bounds-under-the-write-lock), and the ack lists the op as skipped (`text_limit`) |
| The text brought up to date equals the block's | No-op, even with a stale hash |
| Bringing it up to date stopped [at a limit or the budget](#work-bounds-under-the-write-lock) | `over_limit`, with the links that would have moved made plain |
| The walk ends at the block's current text, it took a step or an event came [after the edit's text](#how-old-a-text-is), and the budget cannot pay to read the block's for a link typed since | the same |
| The walk ends at another text than the block's | Incoming wins; the overwritten text, blank or not, lands under a conflict header |
| It ends at the block's, and the edit would take out [a link typed back](#a-link-typed-back), or another that may be one | Incoming wins; the overwritten text lands under a conflict header, however many links to the title the edit adds |
| It ends at the block's, and the edit takes out [a link typed in place of another](#a-link-typed-in-place-of-another) | Incoming wins; the overwritten text lands under a conflict header |
| It ends at the block's, otherwise | Clean apply |

| Edit | Outcome |
|---|---|
| hashless, to a live block | last-write-wins |
| to a gone block, hashed or not | the text lands under a conflict header ([Missing targets](#missing-targets)) |

### The walk

`stale_text.RewriteHistory.walk` picks the steps an edit's text missed.
[contracts/backend.md § Database](backend.md#database) has the rows each
rewrite leaves, and their positions:

| Rows, walk | Outcome | Reason |
|---|---|---|
| rows of the block sharing a `(base_hash, after_hash)` pair | one step, with the positions and sender of the newest row and the copies of every row that has the same ones (`stale_text._step_of`) | a batch too short of budget to read the older rows writes its own beside them |
| a row with no `base_seq` | in no step | nothing says how old its text is |
| the walk at a hash, the edit's `base_text_hash` first | takes the newest step from that hash, of those not taken yet that start no earlier than the step before ended (`base_seq` not below its `after_seq`), then goes on from its `after_hash` | the block went through its rewrites forward in time. A page renamed from A to B, back to A and to B again leaves steps both ways, and a walk that went back would end at a text the block has left |
| the walk at the hash of the block's current text, whether it starts there or comes to it | ends there: no row from that hash is taken, nor read for the walk. The steps before it stay | such a row is from before the block came back to that text ([write-path.md § The walk](../write-path.md#the-walk)) |
| a step already taken | never taken again | a row is never walked twice, however the hashes cycle |
| `MAX_WALK_STEPS` steps taken | the walk stops, and the edit is sorted by the hash it reached | past the bound the edit falls back to the ordinary conflict path |
| a hash with no step left | the walk ends there | |
| a hash whose rows were over `BLOCK_REWRITE_RETENTION_MS` old when a later rename, merge, title migration or page delete ran (`rewrite_log.prune_block_rewrites`) | no step is left; the edit meets the ordinary conflict path. An op's step is as young as its batch, so it can outlive the rename or delete that changed its text: the queue's next edit then walks that step, finds no event, and lands with the old title, with no copy | no offline queue is expected to outlive the retention, and pruning bounds the table |
| a hash whose rows were too costly to read (`ops_apply.BatchHistory._read`) | the walk stops blind; the edit lands `over_limit` | |

A walk covers renames, merges, the title migration, page deletions and ops. No
step says where a title went: only [the events](#where-a-title-went) do.

### A link typed back

An event inside a step of the walk (`base_seq` < `seq` <= `after_seq`) rewrote
the block if the block had the link. One outside every step did not, so the
block had no link to the title then, and one it has now was typed since. The
sender never saw that link go in, so a clean apply must not take it out in
silence. `stale_text.drops_typed_link` asks of each title that the text sent
links, and of each that a [copy](#links-in-a-stale-batch) put in for one of its
`((ref))`s brings, by the events after that copy's position. A copy brings the
titles it links, and those of the links that form where it joins the text. For
these a step that holds the copy begins at the copy's position, if that is
before its `base_seq`: the op that left the step brought the copy up from there.

| By all the events that count for it, the title | By those of them inside the walk | Typed back, if the block now links | Reason |
|---|---|---|---|
| is `same` | not asked | nothing | the edit's link stays as sent |
| is `unnamed` | not asked | nothing, but the walk is in doubt (below) | the edit's link stays as sent, and no event of its own tells where the block's went |
| is `moved` or `gone` | is `gone` | nothing | the block's own link went plain, unless a step of the walk is in doubt (below) |
| is `moved` or `gone` | is `unnamed` | nothing | a page took the title during the walk, so the block's link is to that page |
| is `moved` or `gone` | is `same`, or `moved`, to the title the edit's link ends at | nothing | the link stays |
| is `moved` or `gone` | is `same`, or `moved`, to a title the edit's link does not end at | that title | |

The events that count are the ones that moved the edit's link. So a title
[looked up again from `seen_seq`](#how-old-a-text-is) is followed from there
inside the walk too, and is not passed over as `unnamed`. The walk itself can
have brought that title into the block, and a link typed back to it would
otherwise be lost with no copy.

A step [that an op left](#the-step-an-op-leaves) shows what the events did to
the text its sender sent. The links of that text can have been to other pages
than the block's, so past one the table can be wrong:

| Step of the walk | What it says of the block's links | Reason |
|---|---|---|
| a route's | holds | it moved them |
| the first, of the client whose edit it is | holds, but for a title looked up again from `seen_seq` | the edit's text is as old as that one. But a queue's edits each name the sync they were made after, and the device can have seen a page take the title in between |
| the same, with an [`own_base_seq`](#the-step-an-op-leaves), where a title of the text sent is to one page as of that, and to another as of the step's `base_seq` | is in doubt | the events from `base_seq` say what became of the words as the block held them. The client meant another page by the same words |
| the first, of another client | is in doubt | the edit takes no age from it, or [a route's](#the-step-an-op-leaves), which the text that client sent can be from before |
| any other op's, the same client's too | is in doubt | nothing says that the text it sent is as old as the edit |

There a title is followed twice, by the events from each of the two positions up
to the edit's [`until`](#how-old-a-text-is). It is to one page if it ends at one
title by both, or is `gone` by one delete. It is not if it is `unnamed` by one
alone.

One title can put the whole walk in doubt, whoever left its steps: one of the
text sent that is `unnamed` by the events that count for it. No page had it when
the user typed it, and one has taken it since. The block can have been through a
link to that page, and have had it moved.

With a walk in doubt, the edit also conflicts if the text it would land
as has fewer links to any title than the block's text. That does not wait for a
title to be `moved` or `gone`: two devices can send the same words and mean two
pages, and then the second edit turns the first one's link to another page. The
rule only adds copies. One is needless where the sender took that link out.

### A link typed in place of another

An edit can take a link out after someone else typed one there, in the same
words, to another page. No title the edit still links tells of it. So each
title that the text it would land as has fewer links to than the block's is
asked about (`stale_text.may_be_typed_since`). The title is taken back to each
name the block's link can have had in the edit's text: itself, or any that the
events inside the walk lead to it. Each name is then followed by all the events
from the edit's [`since`](#how-old-a-text-is) to its `until`:

| Of the names that the events inside the walk leave at the title, or lead to it | Typed since | Reason |
|---|---|---|
| all the events lead one to another title | yes | an event outside the walk took that page's title. It would have rewritten the block, had the block linked the page then |
| all the events take the page of one | yes | the same, of a delete |
| all the events leave each at the title | no | the link the sender took out is at that title now |
| one is `unnamed` by all the events, and the others are as in the row above | no | no page had the name when the sender read it |

One such name is enough. The names can be of several pages, and the record does
not say which the block linked.

### The step an op leaves

A client hashes its next edit from the text it sent. So a `create` or
`update_text` whose own block then holds another text leaves a step from the
one to the other (`stale_text.op_step`, written by `ops_core.rewrite_effects`):

| Op | Step | Reason |
|---|---|---|
| the block holds the text sent | none | the next edit's hash matches |
| its text parked, not written (a skip, an `over_limit` edit) | none | the next edit is not of a text the block had |
| any other, whether it applied clean, conflicted or was identical to the block's text | one, however many events moved its links | |
| the step's titles | none | the events say where each title went |
| its copies | every copy the walk's steps hold, though the text sent has no `((ref))` to it, each with the position it had | the next edit can bring the `((ref))` back |
| its positions and sender | as [backend.md § Database](backend.md#database) has them | |
| a step of the block between the same two texts | goes, and the new one is the newest from its hash | the same edit sent again adds no rows, and the client's next edit must follow this one |
| the same, that step a route's or one with an `own_base_seq`, and the op's text from before it ended | the new step keeps that step's `base_seq`, has the op's own in `own_base_seq`, and ends at the later of the two (`stale_text.in_place_of`). It names its own sender | the block itself held the text at that `base_seq`, so a draft on it can be that old on any device. The next edit of the op's client is as old as the op's text |
| the same, the op's text from that step's end or later | the new step keeps its own positions and sender | its titles can mean later pages |
| the rows from the sent text's hash too costly to read | written beside any older step, whose age it cannot keep | a step the client's next edit needs must never be dropped |

| `delete` | Outcome |
|---|---|
| no `base_subtree_hash` | the subtree goes; nothing lands |
| `base_subtree_hash` matches | the subtree goes; nothing lands |
| `base_subtree_hash` differs, and is of [the texts the device showed](#what-a-deleting-device-showed), no link of the subtree being one that may be to a later page | the subtree goes; nothing lands |
| `base_subtree_hash` differs in any other way | the subtree goes, but first the text of the block and of every descendant, blank ones included, lands under the conflict header, nested, with fresh uids (`ops_core.descendant_copy_effects`) |
| `copy_unless`, and every block that goes is the client's by [its record](#block-authors) | the subtree goes; nothing lands |
| `copy_unless`, and any block that goes is not | as `base_subtree_hash` differing: every text of the subtree lands, the client's own too |
| `copy_unless` beside a `base_subtree_hash` | judged by `copy_unless` alone |

`base_subtree_hash` covers the uid and text of the block and every
descendant, not order or nesting (`pkm.contracts.ops.subtree_hash`, with
its web twin in `replica/subtreeHash.ts`).

### What a deleting device showed

The hash is of the texts as the device showed them. The server may have changed
one since: a rename, merge or page delete rewrote it, or it was
[brought up to date](#conflicts) as it arrived. So where the hash differs from
the texts as stored, and the batch has a `seen_seq`, every block is taken back
by its [steps](#the-step-an-op-leaves) (`stale_text.steps_back`) and the hash is
compared once more. From the text the block holds, the newest step that ends at
it, and ends no later than the step taken before starts (`after_seq` <= that
one's `base_seq`), is:

| Step | Taken back | Reason |
|---|---|---|
| a route's, its `after_seq` above `seen_seq` | yes | the device had not heard of it |
| a route's, any other | passed over | the device had |
| an op's of the same client | yes, whatever its positions | a device shows the text it sent until it syncs, and through a sync if it had not sent it yet |
| an op's of another client | passed over | this device never showed the text that one sent |
| one of the first and third rows that holds a copy for a deleted block | no, and the block is taken back no further | someone can have typed in the deleted block since, and the copy has the only text of it left |
| after `MAX_WALK_STEPS` of them | no | |

Each block has one text that it is taken back to, since the hash does not say
which block differs.

The hash then shows that the device had every word that goes. So does one that
matches the texts as stored, and no block is taken back there. A link can still
be to another page than the device showed, typed since in the same words. So
where an event came after `seen_seq`, each title a block links is asked about as
[an edit's](#a-link-typed-in-place-of-another) is. The steps the block was taken
back by stand for the walk, and the lowest of `seen_seq` and their `base_seq`
for the edit's `since`. The copy is kept if one can have been typed since.

A link typed since goes with no copy where its page was deleted in turn. The
block has only the name by then, which the device showed.

A copy that nobody needs can still land. Each case is accepted:

| Case | Reason |
|---|---|
| a page delete copied a block into a text of the subtree since | the table above |
| a page was merged into the next page of a title that one has left since | the block can have linked either page, and the events lead only one of them to the title |
| the device added a link to a title that no page had. One has taken it since, and left | the same words then look like a link to that page |
| the device kept a line unsent through a sync, a title it links named another page by then, or none, and the line was stored as sent | no step says that the line is older than the sync |
| a page was renamed, renamed back, and renamed to the same title again | the last step [replaces the first](backend.md#database), so the way back ends half-way |
| the client's text was changed as it arrived, the device synced, and then another block of the subtree was changed | the first block is taken back to a text that the device no longer shows |
| the batch has no `seen_seq`, or its history budget is spent | nothing says what the device had heard of |

## Missing targets

`ops_core.classify_skip` sorts an op whose target is gone. Every row is
reported in the ack's `skipped` (`ops_core.skip_report`), with `note_page`
null where nothing landed.

| Op, situation | Outcome | `reason` | Journalled |
|---|---|---|---|
| `set_collapsed` / `delete`, block gone | no-op | `block_not_found` | `set_collapsed`'s uid, since a replica holds a ghost |
| `move` / `set_heading` / `set_view_type`, block gone | child `move skipped: block <uid> not found` (or `heading change` / `view type change`) under `(page unknown)` | `block_not_found` | the uid; a move also its destination siblings |
| `update_text`, block gone | text lands | `block_not_found` | the uid |
| `create`, parent gone | not created; text lands | `parent_not_found` | created uid with its page, and parent uid |
| `move`, parent gone | block stays; `move skipped: target parent <uid> not found` | `parent_not_found` | the parent uid, then the moved subtree |
| top-level `create` into a page deleted since `seen_seq`, [renamed first](#where-a-title-went) or not | not created; text lands under the title as sent | `page_deleted` | the created uid |
| top-level `move` onto such a page | block stays; `` move skipped: page `Page` was deleted ``, the title as sent | `page_deleted` | the moved subtree |

- Where a row lands text, a blank text lands nothing. A conflict, by
  contrast, keeps a blank losing text.
- A skipped op resolves no `page_title`.
- A later op in the batch sees a diverted create's block as missing too, and
  a diverted subtree lands flat.
- Of the skipped ops, only a gone block's `move` journals its destination
  siblings (`ops_apply._orphan_move_siblings`).

These are still a 400 for the whole batch:

| Error | Judged by |
|---|---|
| a create's invalid or taken uid; a taken uid outranks a gone parent | `ops_core.plan_op` |
| title syntax in a `create`, `create_page` or `move` `page_title`, or in any ref a text holds; never an `update_text`'s `page_title` | `find_op_title_violation`, before any op applies |
| a skipped op's uid that fails `UID_RE`, among those the table below judges | `ops_core.impossible_uid_reason` |
| a `create` or `move` that would put a block past `MAX_OUTLINE_DEPTH` | `ops_core._check_depth` ([Work bounds under the write lock](#work-bounds-under-the-write-lock)) |

`impossible_uid_reason` judges the uids a skipped op would journal or land
text under:

| Uid of a skipped op | Judged against `UID_RE` | Reason |
|---|---|---|
| the op's own uid, any op but `create` (whose uid `plan_op` judges first) | yes | the journal carries it |
| a diverted `create`'s gone parent | yes | the journal carries it, and the text lands under it |
| a `move`'s gone parent, when the block exists | yes | the journal carries it |
| a `move`'s parent, when the block is gone | no; the op is skipped as `block_not_found` | nothing journals it or lands under it |

## Stale batches

The `page_renames` and `page_deletions` rows together, in `seq` order, are the
events. A daily note's delete is none. An op's `page_title` is as old as the
batch's `seen_seq`: the events above it count, and none without one. One beyond
the journal head is from a replaced database, and reads as 0.

One case is accepted. The feed ships a page's tombstone from any row of the
page ([The changes feed](../sync-and-offline.md#the-changes-feed)), so a pull
that stops between an older row and the delete has the delete, with a
`seen_seq` below it. A page of that title made on the device then is not made,
and its lines go to the daily note as `page_deleted`.

### How old a text is

An op's text can be older than its device's last sync, since a draft is kept
while renames arrive. The walk tells (`stale_text.text_age`). The events that
count for a title are those with `since` < `seq` <= `until`:

| Batch | Walk's first step | `since` | `until` | Reason |
|---|---|---|---|---|
| has a `seen_seq` | none: no hash, a text not walked, or an edit of the current text | `seen_seq` | the journal head | |
| has a `seen_seq` | an op's of the same client, with an `own_base_seq` | the lowest of its `base_seq`, that and `seen_seq` | the journal head | the edit was made on the text that op sent, which can be from before the block last held it |
| has a `seen_seq` | a route's, any other with an `own_base_seq`, or any other op's of the same client | its `base_seq`, or `seen_seq` if that is lower | the journal head | the edit was made on a text the server has rewritten since |
| has a `seen_seq` | an op's of another client, its `base_seq` below the `after_seq` of a route's step from the text the walk starts at (the newest such step, `RewriteHistory.newest_route`) | that step's `base_seq`, or `seen_seq` if that is lower | the journal head | the block held the text at that `base_seq`, so a draft on it can be that old, whatever another client has sent since |
| has a `seen_seq` | any other op's of another client | `seen_seq` | the journal head | this device can have had the same text from the block itself |
| has none | any, whoever sent it | its `base_seq`, whatever its `own_base_seq` | the `after_seq` of the walk's last step | nothing else says how old the text is. From the older one, a title that no page had then could not be looked up again |
| has none | none | no event counts, and the text lands as sent | | |

| Title of the text sent | The events that count | Reason |
|---|---|---|
| `unnamed` by the events after `since`, where that is below `seen_seq` | those after `seen_seq` alone | the user can have added it to the old text after seeing a page take that title |
| any other | those after `since` | |

A link can still end at another page than its writer meant, or go plain, and a
copy can be kept that nobody needs. Each case below is accepted, and in each
but the last the words are kept. For a batch with a `seen_seq`, `props/page_links.LIMITS`,
`own_edits_never_conflict` and `no_link_lost_unseen` allow these and no others. Each has a history in
`props/test_page_links.LIMITS`, or a test of its own where no allowance is
needed:

| Case | Outcome | Reason |
|---|---|---|
| the block lost its text and got it back, or got a text that the device had sent and the server had changed. The device read it then, and the block has another text when the draft arrives | the link is read as of the older text | nothing says which of the two the device read. The fix would cost a delete on every text write |
| a draft is kept through a sync, and the block lost its text and got it back since the draft was read | the link is read as of the text's return, or of the sync if that is earlier | the newest step from the text starts there |
| a draft is kept through a sync, and no rename or delete found the block with its text | the link is read as of the sync | no step says the text is older |
| the same, where one did, but another client has sent that text since, from after it | the link is read as of the sync | the other client's step is the newest from the text, and [tells nothing of this device](#how-old-a-text-is) |
| a title named one page when the block held the text and another, or none, at the sync, and the user adds a link to it after the sync. Or it named none then, and a page made under it since had left it by the sync | the link is read as of the text. If the block got the text back, its last return counts, so the page can be one the device never saw under that title | it cannot be told from a link the text held, and no event says that a page was made |
| the same title, linked in a draft kept through that sync. An edit before it in the queue left the block with the text sent, or a rename gave the block its text back | the link is read as of the sync, so it can open the page that had the title then, and a needless copy can be kept, also by an edit that takes the link out | the block has the text sent, so no walk says it is older than the sync |
| the same, where the page has the title again since, or was merged into the page that has it. The page that had the title at the sync, or the next made under it, was deleted | the link can go plain, and the text the block had is kept as a copy | by the events after the sync, the title's page is gone |
| a later edit of a queue, on a text that a rename or delete from before the sync rewrote, and that another client sent again after the sync; and the queue's edits after it | the link is read as of before that rename or delete. If the block then loses a link, its text is kept as a copy | the other client's step took the route's age and [ends at its own batch](#the-step-an-op-leaves), so the step of this queue's edit before takes that age too, and the walk is [in doubt](#a-link-typed-back) |
| an edit adds a link to a title whose page has left it, and a page the block linked was merged into the next page of that title | a needless copy is kept, whether or not the edit takes another link out | the block's link to the title looks like [one typed since](#a-link-typed-back) |
| an edit adds a link to a title whose page has left it, and a copy for a deleted block brought a link to the page that has the title since | a needless copy is kept | the copy's step does not cover the page's change, so its link to the title looks like [one typed since](#a-link-typed-back) |
| a link [formed where a copy joins the text](#links-in-a-stale-batch), its title one that another link of the text ends at | it can open the page that took the title | links are moved by title and not by place. No property draws a `((ref))` inside a link's brackets, so none allows for it |
| an edit adds a link to a title that no page had at the sync. A page was renamed to it by the time the edit arrived, and has left it since. Then the client's next edit arrives, from the same sync | the link lands as typed, so it makes a new page or opens another one, though the block showed that page's next title. The text the block had is kept as a copy | the title was unnamed when the user typed it, so nothing says which page they meant. Nor does anything say whether another user typed the block's link, so the walk is [in doubt](#a-link-typed-back) |
| an edit links a title that no page had at the sync, and a page has been renamed to it since. The edit takes another link out | a needless copy is kept, unless the block has the text the edit was made on | the walk is [in doubt](#a-link-typed-back), so any link that goes is kept |
| a rename or delete found the block with the edit's text, and the client had sent the same words from before that. The batch has no `seen_seq` | the link is read as of that rename or delete: it can go plain, or open another page. The text the block had is kept as a copy | with no `seen_seq` the step's `base_seq` counts, whatever its [`own_base_seq`](#how-old-a-text-is). By the two the title is to two pages, so the walk is [in doubt](#a-link-typed-back) |
| with a `seen_seq` or none, a client sent words that the block held for a later page, and its next edit takes another link out | a needless copy is kept | the walk is [in doubt](#a-link-typed-back), so any link that goes is kept |
| a queue has no `seen_seq`, and a rename or delete changes the block between two of its sends. The first edit's page had been renamed or deleted once more than the walk showed | the first edit's link opens another page that has the title now, and the second's goes on to where its own page went, or goes plain. The text the block had is kept as a copy | events count up to the [end of the walk](#how-old-a-text-is), and the second edit's walk ends later. No property draws a turn inside a queue, so none allows for it |
| an edit takes a link out past an op's step that is [in doubt](#a-link-typed-back): another client's edit of the same words, or one of its own that the walk does not start with. A tab reloaded is another client, so its queue can meet the step of an edit it sent before the reload | a needless copy is kept | nothing says whose link goes. `own_edits_never_conflict` needs no allowance for it: someone else has typed since, or the queue does not go on from its last edit |
| an edit of a text read before a sync adds a link to a title that a page was renamed to between the two. The page leaves the title, the device syncs again with its draft open, and the next edit arrives | the link lands as sent, and no copy is kept. It makes an empty page, or opens the next page to have the title, though the block showed the first page's next title | the first edit's step says [how old its text was](#the-step-an-op-leaves), and not when its device had synced. No page had the title then, so it is looked up again from the second sync, after the page had left it. One more position kept would only move the case one edit on |
| an edit takes a link out, and another of its titles was taken by a page between two syncs of the device, each with an edit queued after it, and has moved since | a needless copy is kept | the walk is [in doubt](#a-link-typed-back), so any link that goes is kept |
| an edit with no `seen_seq`, and no step in its walk, takes a link out. Another user has [typed one in its place](#a-link-typed-in-place-of-another) since, in the same words | the user's link goes too, with no copy | nothing says how old the edit's text is |
| a draft is kept open while its device syncs, and then takes a link out. Another user has typed one in its place, in the words the draft has, and the event that took the first one's title is from before the sync | the same | its `seen_seq` says that the device had heard of that event. Nothing says that the draft is older |

### Where a title went

`page_events.PageEvents.follow` takes the events that count, in order, for a
`page_title` or a title in a text. It compares titles as the batch's title reader spells them, and looks up a blank
one as `UNTITLED_PAGE_TITLE`.

| Event | The title (`Fate.kind`) | Reason |
|---|---|---|
| a rename or merge away from it | `moved`: it becomes the new title, and is followed on from there | |
| a delete of it | `gone`, whatever comes later | a page made since under the title is another |
| a rename to it that is no merge, before any event of the two rows above | `unnamed`: it stays as sent, whatever comes later | no page had the title before the events that count, so the sender meant one it made, not the page that borrowed the name |
| any other, a merge into it included | no change; `same` when no event changes it | |

No event tells of a page being made. So where no page had the title at the
position the text or the `page_title` is as of, what has happened to it since
decides:

| Since then, a page was | The title | A page made offline under it, and its lines | Reason |
|---|---|---|---|
| renamed to it | `unnamed` | the page is made, and holds them | the sender meant a page of their own, not the one that borrowed the name |
| made under it, then deleted | `gone` | its `create_page` is dropped, and the lines land under a header, reported `page_deleted` | it reads as a page that had the title all along, and a delete wins |
| made under it, then renamed or merged | `moved` | its `create_page` changes nothing, and the lines go on the renamed page | it reads the same way. With no rename, both devices' lines would be on one page |

An op whose page was renamed or merged to a day deleted since makes that day
again.

| Op, its `page_title` | Outcome |
|---|---|
| `create_page`, top-level `create` or `move`: `moved` | applied as if it named the new title |
| the same: `same` or `unnamed` | applied as sent |
| `create_page`: `gone` | dropped, not reported; the replica removes its page (`dropStrandedLocalPages`) |
| top-level `create`: `gone` | skipped as `stale_create` (a `SkipKind`), reported `page_deleted` (a `SkipReason`) ([above](#missing-targets)) |
| top-level `move`: `gone` | skipped as `stale_move`, reported `page_deleted` ([above](#missing-targets)) |
| `create` or `move` under a live parent | not looked up: the [parent's page](#concurrent-structure-edits) places it |
| `update_text`, block gone; `create`, parent gone | names the page in the [header](#conflicts) |
| top-level `move`, block gone: `moved` | the destination siblings journalled are the new title's page's |
| the same: `same`, `unnamed` or `gone` | they are those of the page with the title as sent |

A create under a gone parent names the page the user meant, so never another
that has a `gone` title now. The move's journal rows re-ship the lines the
device shifted, and a device that has pulled that other page [replays its
pending move onto it](../sync-and-offline.md#applying-a-window-over-pending-edits).

### Links in a stale batch

| Text | Brought up to date |
|---|---|
| a hashed `update_text`'s, on a live block | by its [age](#how-old-a-text-is), and with the copies its [walk](#the-walk) holds |
| a `create`'s, a hashless `update_text`'s | by the events after `seen_seq`; it has no walk, so no copies |
| one that lands under a header: the block, the parent or the page gone | the same, hashed or not |

Every title of the text as sent is [followed](#where-a-title-went), and then
all its links change in one pass (`link_moves.move_links`), so that no link is
moved twice and two pages that swapped names swap in the text:

| Link, tag or leading attribute to a title that | Becomes | Reason |
|---|---|---|
| is `same` or `unnamed` | stays as sent | |
| `moved` | names the new title, in the form the renames in turn would give it. A tag or attribute that a name on the way needed brackets for keeps them | the block's own link has that form, and an edit that changed nothing must not rewrite it |
| is `gone`, never renamed first | plain text, spelled as sent | |
| is `gone`, renamed first | plain text, the last name the page had; as sent where that name holds a backtick | the block's own link reads so |
| is `gone`, a leading `Title::` | as plain text is, and fenced in place, `` `X`:: v `` (`unlink.defuse_attribute`) | plain, it would still index a ref |
| the same, its page renamed on the way to a title that no attribute can spell, such as one with a colon (`rename.attribute_needs_brackets`) | plain, with no fence and no `::`: `A:: v` is `x: y v` once A was renamed "x: y" and deleted | the rename made the block's own attribute a `[[link]]`, and the delete made that plain |
| shows only once a link round it went plain | as the rows above, for the title it has in the text sent | |
| the same, its title a last name this pass wrote and no link of the text sent | plain | the link was never the sender's |
| the unlink's passes leave | fenced, its title in backticks inside its brackets (``[[`a[`]]``, `` #`T` ``) | |

Then the walk's copies go in for the text's `((ref))`s to deleted blocks
(`stale_text._fill_refs`):

| Copy | Outcome | Reason |
|---|---|---|
| several steps hold one for the same block | the first the walk meets | |
| the order | by the position each is as of, oldest first, those of one position together | a copy can hold a `((ref))` that a later one fills |
| a `((ref))` that came in with a newer copy, the older copy one for it | stays | that block was already gone when the newer copy was made |
| a link in the copy | moved as the text's are, by the events after the copy's position, before the copy goes in | the copy was made plain or renamed up to there. A leading `Name::` is no attribute there |
| a link that neither the text nor a copy had, formed where they join | moved the same way, once the copy is in | |
| the same, but the text or a copy, its links moved, links that title too | stays as formed | links are moved by title, and the title reads as one that has been moved |
| the same, to the last name of a `gone` page that this pass wrote in a copy | plain | it is that page's name, and a link would make the deleted page again |
| the same, to the page whose own delete made the copy | plain | the delete unlinked the block with the copy in it, and a link would make the page again |

## Concurrent structure edits

| Op, situation | Outcome | Journalled |
|---|---|---|
| `create` under a live parent on another page than its `page_title` | created on the parent's page | the block |
| `move` under a parent no longer on the page `page_title` names | moved onto the parent's page | the subtree |
| `move` whose target is the block or its descendant | skipped as `move_cycle`, reported `cycle`; child `move skipped: would create a cycle` under the block's header | the moved subtree, root first |

## Block authors

`block_authors` has one row per block, which outlives it. A block with no row
is nobody's.

| Column | Holds |
|---|---|
| `made_by` | the client that first created the block, while no other has written its text or put it back; else null |
| `placed_by` | the client that last created it, while no other has written its text since; else null |

| Event | `made_by` | `placed_by` |
|---|---|---|
| `create`, no row yet | the client | the client |
| `create`, row there | kept if it is the client, else null | the client |
| `update_text` that changes the stored text, clean or in conflict | kept if it is the client, else null | the same |
| the same, and a step of the edit's walk holds a copy of a deleted block's text (an `inline` row), whether or not the edit has the `((ref))` | null | null |
| `update_text` that leaves the stored text as it is | kept | kept |
| a page delete that copies the text of a `((ref))` into the block (`page_changes.delete_page_unlinking`) | null | null |
| any other rewrite by the server: a rename, a merge, a page or asset delete that takes a link out | kept | kept |
| `move`, `set_heading`, `set_view_type`, `set_collapsed` | kept | kept |
| the block is deleted by any route, row there | kept | kept |
| the same, no row | null | null |
| a skipped op, an `over_limit` edit, a batch that is a 400 | kept | kept |

| `copy_unless` | Sent by | A block is the client's when |
|---|---|---|
| `made_here` | the undo of a create | `made_by` is the batch's `client_id` |
| `placed_here` | the redo of a delete | `placed_by` is the batch's `client_id` |

`shared/fixtures/block_authors.json` holds the server and the web's fake server
to these.

## Page mutations and the sidebar

`unlink.plan_page_delete` decides, before any write:

| Inbound reference | Delete does |
|---|---|
| `[[Title]]`, `#Title`, `#[[Title]]` | becomes plain text |
| `((uid))` to a block of the page | replaced by a copy of that block's text, without its task marker or leading attribute, newlines folded, and its links to the page made plain |
| a `((uid))` inside that copy to a block of the page, itself included | replaced by that block's text, stripped and folded as above; a ref to a page block inside that becomes empty, so a cycle ends (`unlink._Copies`) |
| a query macro naming the page | refused: 409 with `blockers` (`DeleteBlockerModel`), `reason` `query`; nothing changes |
| a leading `Title:: v` | refused, `used_as_attribute` |
| the inlined copies would carry the block past a text limit | refused, `limit` |
| unlinking would change the leading attribute name (`[[Title]]:: v`) | refused, `attribute` |
| rewritten text still references the page | refused, `residual` |

A rename (`page_changes.rename_page_rows`) does this to a block that references the
page, whichever page it is on:

| Reference, new title one word | Becomes |
|---|---|
| `[[Old]]`, `#Old` | `[[New]]`, `#New` |
| a leading `Old::` | `New::` |

`POST /api/page/{title}/rename` without `allow_merge`, judged in this order.
A refusal changes nothing:

| Case | Outcome |
|---|---|
| the new title is blank, over `MAX_PAGE_TITLE_CHARS`, or of refused syntax (`title_syntax_reason`) | 422 |
| no such page | 404 |
| the new title is the page's own | 400 |
| the page is a daily note | 400 |
| the new title is a page | 409 |
| the rewrite would carry a block past a text limit (`RewriteTextLimitError`) | 422 |
| otherwise | 200; the page and its blocks take the new title, and no page keeps the old one |

`unlink_title_refs` repeats until the text is stable, at most the text's
`[[` depth plus `PASSES_PAST_DEPTH` passes. A link the passes leave makes the
source `residual` (`unlink.unlink_settled`). Rewritten blocks get a reindex.
[contracts/backend.md § Database](backend.md#database) has the
`block_rewrites`, `page_renames` and `page_deletions` rows a rename or delete
leaves.

## Work bounds under the write lock

| Bound | Constant | Judged in | Past it |
|---|---|---|---|
| a request body | `PRIVATE_BODY_MAX_BYTES` (`auth_gate_core.py`) | `auth_gate_core.private_body_cap`, in `AuthGateMiddleware` | 413 ([request-boundary.md § Auth](../request-boundary.md#auth)) |
| ops in a batch | `MAX_OPS_PER_BATCH` (`contracts/ops.py`) | `OpBatch.ops`, as FastAPI validates the body | 422 |
| a client's block text | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING` (`contracts/ops.py`) | `ops_core.find_op_text_limit_violation` over `text_limits.text_limit_violation`, from `judge_batch` | the whole batch is a 400, unless already applied |
| a page title a `create`, `create_page` or `move` names, or a ref title in a text | `MAX_PAGE_TITLE_CHARS` (`contracts/titles.py`) | `refs.title_length_over`, from `ops_core.find_op_title_violation` in `judge_batch` | as for a block's text |
| where a client's create or move puts a block | `MAX_OUTLINE_DEPTH` (`contracts/ops.py`) | `ops_core._check_depth`, from `plan_op` | the whole batch is a 400 |
| where a conflict entry or a diverged delete's copy lands | `MAX_OUTLINE_DEPTH` | `ops_apply._conflict_landing`, `ops_core.descendant_copy_effects` | never refused; placed no deeper than the cap |
| a conflict header or skip note naming a page | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING` | `conflict_notes._fitted` | the name becomes `LONG_TITLE_LABEL` |
| bringing one text up to date | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING`, `MAX_UNLINK_WORK` (`text_limits.py`) | `stale_text.land_text`, as the table below has it | [a text past a limit](#a-text-past-a-limit-or-the-budget) |
| what a batch derives from the server's history | `MAX_BATCH_HISTORY_WORK`, `ROW_CHARS` (`stale_text.py`) | `ops_apply.BatchHistory._read` for the rows a walk reads, `stale_text._Budget` for a text's landing | the same. The text that passes it spends what is left, so the batch's later texts that need any stop too |
| taking a deleted subtree back | the same | `ops_apply._device_showed`, for the rows of every block of it, `ROW_CHARS` each, and the length of its texts. Where the hash matches, the texts alone, and only if an event came after `seen_seq` | the subtree lands as a conflict, and what is left is spent |
| finding and following titles | none | | not charged: a title needs an event of its own to join a long chain, so the renames people make bound the work |
| a route's rewrite of stored text: rename, merge, title migration, asset strip | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING` | `text_limits.rewrite_text_limit_violation`, from `page_changes.rewrite_snapshotted_blocks` (`RewriteTextLimitError`) and `routes_assets._strip_references` | refused before any block is written: a rename or merge 422, the migration 409, the strip 409 with `blockers` ([files-and-assets.md](../files-and-assets.md#assets-and-the-file-browser)) |
| a page delete's copies: per page block, per source, and in total | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING`, `MAX_UNLINK_WORK`; the total, `MAX_DELETE_COPY_CHARS` (`unlink.py`) | `unlink._copy_length`, then `text_limits.unlink_refused` on each copy and each source, from `unlink.plan_page_delete` in source order | the source is refused, blocker `limit`, on the delete and its preview alike |

`stale_text.land_text` stops when:

| Work | Stops when | Reason |
|---|---|---|
| making links plain | the text's length on the way, the backticks of fences left out, passes `MAX_BLOCK_TEXT_CHARS` | a page's last name can be longer than the title sent |
| the rename splice | the projected length (`spans.spliced_length`), the same left out, passes `MAX_BLOCK_TEXT_CHARS` | judged before splicing, so a text far past the cap is never built |
| the splice of one position's copies | the same | as above |
| the text with those copies in, before the links they form are moved | it nests past `MAX_LINK_NESTING`, deeper than the text entering the splice (`text_limits.unlink_refused`) | copies that each nest within the cap can join into one deep link |
| the same | its depth times its length passes `MAX_UNLINK_WORK`, and passes the entering text's depth times length | the unlink peels one layer per pass over the whole text |
| the whole, at its end, if a copy went in or a title that went in made the text longer or brought brackets | it nests past `MAX_LINK_NESTING`, deeper than the text sent (`text_limits.rewrite_nesting_violation`) | a new title can nest. The length is not judged again: it was before each splice, and a fence's two backticks are allowed past it |
| any of these, or the rows of the [step](#the-step-an-op-leaves) it would leave | the batch's budget cannot pay for it | |

The order the judges run in:

1. `judge_batch` judges every op's text, a skipped op's included, then the
   titles.
2. A batch already in `applied_batches` replays its stored ack, whatever
   the judges said.
3. `plan_op` judges a create or move by the level of the deepest block it
   places, with the batch's earlier ops applied. A skipped op is not judged
   for depth.

| Text an op touches | Outcome |
|---|---|
| text the op sends | judged against the limits |
| a stored row over a limit, which a move, `set_*` op or delete touches | goes through: only sent text is judged |
| a server rewrite (`rewrite_text_limit_violation(before, after)`) or unlink (`unlink_refused`) of an over-limit row | each limit judged on its own: allowed level with the row or better, never worse |
| a move that leaves a legacy subtree past the depth cap | refused |
| a server-made landing at the depth cap | keeps all its text; only the nesting below the cap is lost (`ops_core.descendant_copy_effects`) |

### A text past a limit or the budget

A link that would have moved is one whose title is `gone`, or is now another.
The link to a page renamed away and back stays.

| Text | Outcome | Reason |
|---|---|---|
| a hashed `update_text`'s, on a live block | lands `over_limit`: under a conflict header as sent, with each link that would have moved made plain, spelled as sent, or fenced (`link_moves.plain_links`) | left a link, it would make the old page again |
| the same, its walk blind | the same, with every link made plain | nothing says how old the text is |
| a `create`'s, a hashless `update_text`'s | written, with the same links made plain. Never refused, and not reported as skipped | the user did not make the rename. The [step](#the-step-an-op-leaves) it leaves lets the device's next edit apply clean, its links looked up afresh |
| one that lands under a header | lands there, with the same links made plain | |

A page delete judges each copy at its projected length before building any
(`unlink._copy_length`, `unlink._Copies`), so it can refuse a delete whose
final text would fit. A projected `limit` is reported ahead of `attribute`
and `residual`.
