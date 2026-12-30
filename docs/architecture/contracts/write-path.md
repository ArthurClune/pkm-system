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
| text a write stores: an op's, a replay's or a conflict entry's | each `[[T]]`, `#T` and leading `T::` ref creates page T if absent (`ReindexRefs`, `store.index_ref`); a blank, refused or over-long title creates none | a `refs` row points at a page row |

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
| Block exists, move target gone or inside it, or a replayed edit over a text limit | `` [[conflict]] [[Page]] — ((uid)) `` |
| Guarded `delete` whose subtree changed, or an undo's or redo's (`copy_unless`) that takes another client's words | `` [[conflict]] [[Page]] — deleted while edited elsewhere `` |
| Any of these, when the page's name would put the header past a [text limit](#work-bounds-under-the-write-lock) | the name replaced by `(page title too long)` (`LONG_TITLE_LABEL`) |

A page that exists is named by its stored title, never the hint's spelling
(`conflict_notes.existing_page_label`).

`replay_core.classify_text_edit` sorts a hashed `update_text` on a live block,
checking in this order:

| Situation | Outcome |
|---|---|
| `base_text_hash` matches a pre-rewrite snapshot of this block, and not its current text | The `block_rewrites` rows replay over the incoming text (`replay_core.replay`), as far as the walk below goes, and it then meets the rows below |
| A replay step is refused (`_replay_step`), or the walk reaches rows too costly to read | The block keeps its text; the edit lands under a conflict header, with the links the [`over_limit` row](#work-bounds-under-the-write-lock) names made plain, and the ack lists the op as skipped (`text_limit`) |
| Incoming text, replayed if any step was taken, equals current | No-op, even with a stale hash |
| A step was taken and the replayed text is over a text limit | As a refused step: `text_limit` |
| `hash(current)` equals the hash the replay reached, or `base_text_hash` when no step was taken | Clean apply |
| The same, but the batch's stale unlink made plain a title the edit's base may have linked (the table below), and the current text links it (`drops_retyped_link`) | Incoming wins; the overwritten text lands under a conflict header, however many links to the title the edit adds |
| The same, but the base had no link to the title, and the current text has more links to it than the replayed text, under the name the later steps gave it | Incoming wins; the overwritten text lands under a conflict header |
| The same, but a later replayed delete unlinks that title | Clean apply: the current text's links to the title came from another page renamed to it since |
| `hash(current)` differs from the hash the replay reached, or from `base_text_hash` when no step was taken | Incoming wins; the overwritten text, blank or not, lands under a conflict header |

In a [stale batch](#stale-batches) the stale unlink runs before the replay,
and a hashed edit's link to a deleted title goes to one of them. The first
replayed step to name the title says whether the edit's base linked it
(`replay_core.followed_titles`):

| First step to name the deleted title | The base's link to it |
|---|---|
| renames or merges its page away, or deletes it | had one |
| merges a page into it, the block linking it already ([the row that says so](backend.md#database)) | had one |
| renames a page to it, or merges one into it, with no such row | had none |
| none | may have had one |

The first row that fits says who owns the edit's links to the title:

| The base's link, followed through every step | Owner of the edit's links to the title (`replay_core.ownership`) | Reason |
|---|---|---|
| none | the stale unlink | the edit added the link, to the page deleted |
| a step unlinks it | the replay: they go plain | |
| ends at a title deleted since `seen_seq`, itself or another, and the steps stop short of the block's current text | the stale unlink | |
| ends at another title, which the block does not link now, and the steps stop short of its current text | the stale unlink | the page was renamed again, or the user took the link out |
| ends at another title, which a page holds | the replay: they follow it | the page was renamed, and another deleted under its old name; or the link was typed back and that page renamed |
| ends at another title, which no page holds (`rewrite_log.live_titles`) | the stale unlink | the page went after a user typed over the block, so no row says so, and the links would re-create it |
| ends at the title, the block links it now, and its page is older than the title's last delete (`rewrite_log.older_pages`) | the replay, which leaves them | the page was renamed away and back, and another had the title when it was deleted |
| ends at the title, otherwise | the stale unlink | the title has no page, or one a user made by typing the link back |

`replay_core.RewriteHistory.walk` picks the steps a replay takes:

| Rows, walk | Outcome | Reason |
|---|---|---|
| rows of the block sharing a `(base_hash, after_hash)` pair, from one rewrite or several | one step, holding every title and copy of those rows (`replay_core._rewrite_steps`) | a row keeps no other mark of the rewrite that wrote it |
| the walk at a hash, the edit's `base_text_hash` first | takes the newest step from that hash not taken yet, then goes on from its `after_hash` | |
| the walk at the hash of the block's current text, whether it starts there or comes to it | ends there: no row from that hash is taken, nor read for the walk. The steps before it stay | such a row is from before the block came back to that text ([write-path.md § Conflicts](../write-path.md#conflicts)) |
| a step already taken | never taken again | a row is never replayed twice, however the hashes cycle |
| `MAX_REPLAYED_REWRITES` steps taken | the walk stops, and the replayed edit meets `classify_text_edit`'s checks above as based on the hash it reached | past the bound the edit falls back to the ordinary conflict path |
| a hash with no step left | the walk ends there | |
| a hash whose rows were over `BLOCK_REWRITE_RETENTION_MS` old when a later rename, merge, title migration or page delete ran (`rewrite_log.prune_block_rewrites`) | no step is left; the edit meets the ordinary conflict path | no offline queue is expected to outlive the retention, and pruning bounds the table |
| a hash whose rows were too costly to read (`ops_apply.BatchReplay._read`) | the walk stops blind; the edit lands `over_limit` | |

| Edit | Outcome |
|---|---|
| hashless, to a live block | last-write-wins |
| to a gone block, hashed or not | the text lands under a conflict header ([Missing targets](#missing-targets)) |

The replay covers renames, merges, the title migration and page deletes
(`replay_core._replay_step`).

`ops_core.rewrite_effects` records what a `create` or `update_text` wrote
as a `block_rewrites` chain (`RecordRewrite`), built by
`replay_core.rewrite_chain`:

| Written text | Rows recorded | Reason |
|---|---|---|
| equals the sent text, or no stale unlink or replay touched it | none | |
| parked under a conflict header instead of written (a skip, an `over_limit` edit) | none | |
| differs from the sent text by a stale unlink, then replayed steps | one group per pass that changed the text, each hashed from the text before it to the text after it, chained from `text_hash(sent)` | the client hashes its next edit from the text it sent |
| a stale unlink's pass | an `unlink` row per title the stale unlink owns and the sent text links (`replay_core.stale_titles_linked`) | |
| a replayed step's pass | the step whole: every title and copy it holds, not only what the sent text moved | a ref or link the next edit adds back must still get its copy or lose its link |
| the same, the step's row for [a merge's target the block linked already](backend.md#database) | recorded only when the text before the pass links the title | the row says the text had a link of its own, and the sender may have taken it out |
| the chain does not replay from `text_hash(sent)` to the written text | none | the rows a later edit replays must make the text the server wrote |
| a row already stored, its step the newest from its hash | not written again (`replay_core.RewriteHistory.not_stored`) | the same edit sent again would multiply the rows |
| a row already stored, behind a newer step from the same hash that leads elsewhere | written again, so its step is the newest | the walk takes the newest step, and the client's next edit must follow this one |
| the same, but the chain passes that hash again later | not written again: only the chain's last row from a hash has to be the newest | the same edit sent again would multiply the rows |
| a row whose hash's stored rows were too costly to read | written | a row the client's next edit needs must never be dropped |

| `delete` | Outcome |
|---|---|
| no `base_subtree_hash` | the subtree goes; nothing lands |
| `base_subtree_hash` matches | the subtree goes; nothing lands |
| `base_subtree_hash` differs | the subtree goes, but first the text of the block and of every descendant, blank ones included, lands under the conflict header, nested, with fresh uids (`ops_core.descendant_copy_effects`) |
| `copy_unless`, and every block that goes is the client's by [its record](#block-authors) | the subtree goes; nothing lands |
| `copy_unless`, and any block that goes is not | as `base_subtree_hash` differing: every text of the subtree lands, the client's own too |
| `copy_unless` beside a `base_subtree_hash` | judged by `copy_unless` alone |

`base_subtree_hash` covers the uid and text of the block and every
descendant, not order or nesting (`pkm.contracts.ops.subtree_hash`, with
its web twin in `replica/subtreeHash.ts`).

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
events. `rewrite_log.load_events` says which count for a batch:

| `seen_seq` | Events that count |
|---|---|
| absent | none |
| at or below the journal head | those with a `seq` above it |
| beyond the journal head | all, since it is from a replaced database |

### Where a title went

`page_events.PageEvents.follow` takes the events that count, in order. It
compares titles as the batch's title reader spells them, and looks up a blank
one as `UNTITLED_PAGE_TITLE`.

| Event | The title (`Fate.kind`) | Reason |
|---|---|---|
| a rename or merge away from it | `moved`: it becomes the new title, and is followed on from there | |
| a delete of it | `gone`, whatever comes later | a page made since under the title is another |
| a rename to it that is no merge, before any event of the two rows above | `unnamed`: it stays as sent, whatever comes later | no page had the title at `seen_seq`, so the sender meant one it made, not the page that borrowed the name |
| any other, a merge into it included | no change; `same` when no event changes it | |

A daily note's delete is no event. An op whose page was renamed or merged to a
day deleted since makes that day again.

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

A stale title is one that an event that counts deleted
(`page_events.deleted_titles`). A page re-created after its delete still
matches until its row is pruned.

| Op in a stale batch | Outcome |
|---|---|
| a `create`'s or hashless `update_text`'s text linking a stale title | the links become plain text (`replay_core.unlink_stale_text`) |
| a hashed `update_text`'s text, the same | the links become plain text, but for those [the replay owns](#conflicts) |
| a hashed `update_text` that lands `over_limit`, or whose block is gone | every link to a stale title becomes plain text |
| a leading `Title::` naming a stale title | fenced in place, `` `X`:: v `` (`unlink.defuse_attribute`), so it indexes no ref; the unlink replay defuses too |
| a link the unlink's passes leave | fenced by `unlink_stale_refs`, its title in backticks inside its brackets (``[[`a[`]]``, `` #`T` ``) |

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
| the same, and a replayed step holds a copy of a deleted block's text (an `inline` row), whether or not the edit has the `((ref))` | null | null |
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
| one replay step | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING`, `MAX_UNLINK_WORK` (`text_limits.py`) | `replay_core._replay_step`, before it splices (`spans.spliced_length`, `text_limits.unlink_refused`); then `classify_text_edit` judges the result | the edit lands `over_limit` |
| a batch's replays | `MAX_BATCH_REPLAY_WORK`, `ROW_CHARS` (`replay_core.py`) | `ops_apply.BatchReplay._spend`, from `BatchReplay._read` and `BatchReplay.charge` | the edit lands `over_limit`; its step spends what is left, so every later step stops before splicing |
| a route's rewrite of stored text: rename, merge, title migration, asset strip | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING` | `text_limits.rewrite_text_limit_violation`, from `page_changes.rewrite_snapshotted_blocks` (`RewriteTextLimitError`) and `routes_assets._strip_references` | refused before any block is written: a rename or merge 422, the migration 409, the strip 409 with `blockers` ([files-and-assets.md](../files-and-assets.md#assets-and-the-file-browser)) |
| a page delete's copies: per page block, per source, and in total | `MAX_BLOCK_TEXT_CHARS`, `MAX_LINK_NESTING`, `MAX_UNLINK_WORK`; the total, `MAX_DELETE_COPY_CHARS` (`unlink.py`) | `unlink._copy_length`, then `text_limits.unlink_refused` on each copy and each source, from `unlink.plan_page_delete` in source order | the source is refused, blocker `limit`, on the delete and its preview alike |

`replay_core._replay_step` stops a replay step, and the edit lands
`over_limit`, when:

| Step | Stops when | Reason |
|---|---|---|
| its rename splice | the projected length (`spans.spliced_length`) passes `MAX_BLOCK_TEXT_CHARS` | judged before splicing, so a text far past the cap is never built |
| its inline splice | the projected length passes `MAX_BLOCK_TEXT_CHARS` | as above |
| the spliced text, before its unlink | it nests past `MAX_LINK_NESTING`, deeper than the text entering the step (`text_limits.unlink_refused`) | copies that each nest within the cap can join into one deep link |
| the spliced text, before its unlink | its depth times its length passes `MAX_UNLINK_WORK`, and passes the entering text's depth times length | the unlink peels one layer per pass over the whole text |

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
| an `over_limit` edit | lands as sent, with every title its replay deleted or renamed away made plain (`replay_core.over_limit_landing_text`). The walk goes on past the step that stopped, as far as the block's current text, so the titles of every later step it reaches are made plain too |
| an `over_limit` edit whose walk was blind | lands as sent, with every link made plain (`over_limit_landing_text`, on `Walk.blind`) |
| a server-made landing at the depth cap | keeps all its text; only the nesting below the cap is lost (`ops_core.descendant_copy_effects`) |

A page delete judges each copy at its projected length before building any
(`unlink._copy_length`, `unlink._Copies`), so it can refuse a delete whose
final text would fit. A projected `limit` is reported ahead of `attribute`
and `residual`.
