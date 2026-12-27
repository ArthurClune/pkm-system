---
# pkm-u07c
title: An edit of a block typed back to its pre-rename text replays the rename
status: completed
type: bug
priority: normal
created_at: 2026-12-23T18:34:18Z
updated_at: 2026-12-26T22:09:22Z
---

## Symptom

A page Old is renamed to New, and the user then types `see [[Old]]` back into a block the rename had changed. The next guarded edit of that block turns the link into `[[New]]` and saves a copy of the block's text under a `[[conflict]]` header on today's daily note, though nobody else edited it. The command reports neither: marking it done stores `{{DONE}} see [[New]]`, and new text `see [[Old]] too` stores `see [[New]] too`.

## Steps

1. Create a block `see [[Old]]`.
2. Rename the page Old to New. The block now reads `see [[New]]`.
3. `pkm update <uid> "see [[Old]]"`. The block reads `see [[Old]]`, as asked.
4. `pkm update <uid> -D`. The block reads `{{DONE}} see [[New]]`; expected `{{DONE}} see [[Old]]`.

Any `update_text` with a `base_text_hash` does it, a batch `mark` included. An edit without the hash does not.

## Cause

`replay_core.classify_text_edit` walks the block's `block_rewrites` rows from the edit's `base_text_hash` before it compares that hash with the current text. The rename's row starts from the hash of `see [[Old]]`. That hash is also the current text's again, so an edit made on the current text looks like a stale one from before the rename.

The replay is for an edit made before the rename (docs/architecture/write-path.md, "Conflicts"). An edit whose base hash is the current text's hash is not stale, whatever rows start from it.

## To decide when fixing

- Whether a base hash equal to the current text's should skip the walk. The rows a rewrite chain leaves (`rewrite_chain`) start from the text a client sent, so check that no chain needs the walk in that case.
- docs/architecture/contracts/write-path.md states the replay before the clean apply, so its rows and the property model change with the fix.

## Summary of Changes

**Symptom.** After a page is renamed and the old text typed back into a block, the next guarded edit of that block turned the link into the new title. It also left a copy of the block's text under a `[[conflict]]` header on today's daily note, though nobody else had edited it. The same happened after a page delete. After a rename and its undo, an edit naming the title in between had that title changed, with no conflict copy.

**Cause.** `replay_core.classify_text_edit` walked the block's `block_rewrites` rows from the edit's base hash before comparing that hash with the current text's.

**Decided.** A replay ends when it reaches the hash of the block's current text (`replay_core.RewriteHistory.walk`), and takes and reads no row from there. An edit made on the current text is the case of no steps. Any rewrite moves a block off the text it starts from, so a row that starts from the current text is from before the block last came back to it.

- A block comes back to an old text when somebody types it back, when a second rename undoes the first, or when a delete is undone. The hash cannot tell an edit made since from one made before the renames, so a stale edit that links a title renamed away re-creates that page, empty.
- Two devices that edit the same typed-back text: the first lands clean, and the second replays the old rename and leaves a conflict copy.
- A `((ref))` typed back after its page's delete stays as typed, and so does one a stale edit adds. Before, the replay put the deleted block's words there.
- A stale batch's unlink that makes plain a link somebody typed back keeps the overwritten text under the conflict header (`replay_core.drops_retyped_link`). It asks whether the edit costs the block a link, not whether the block links the title: when another page has taken the deleted one's name, the block's link is that page's, and a copy would repeat for every edit in a queue. Links are counted, since after a merge the one lost can read the same as one kept. So a link the edit adds to the same page hides a lost one, and no copy is kept then (pkm-qjel has the cases).
- One false copy is left: an edit that swaps a link to a renamed page for one to the deleted page whose name it took. The rewrite rows cannot tell a rename from a merge, where the same texts would mean a lost link, so the text is kept. It does not repeat.
- An older bug found on the way has its own bean, pkm-qjel: a stale unlink takes the wrong link when a deleted page had taken a renamed page's name. Here the overwritten text is now kept as a conflict, unless the edit adds a link to the same page.

**Also fixed, found by the new property and older than this change.**

- That typed-back link was lost with no copy when its page had been renamed since.
- A queue sent by a device that missed a delete left a false conflict copy when a later rename started from the same text. The chain row its next edit needed was already stored, so it was not written again and the later rename hid it (`ops_apply.BatchReplay.recorded`).

The rules are in `docs/architecture/write-path.md`, "Conflicts", and their cases in `docs/architecture/contracts/write-path.md`, "Conflicts".

**Tests.** Unit and endpoint cases for the steps above, the CLI's `update`, `update -D` and batch `mark`, and the replay budget. The ops state machine types a rewritten text back. `test_typed_back`, in the same file, adds renames, deletes and queued edits on one block, with a floor on walks that end part-way. It also checks, without the model's rules, that an edit leaves no conflict copy when nobody typed since its device last held or sent the text, unless a link the sender kept went plain or the sender swapped a link for one that did. Mutants in `test_teeth.py` cover the walk's end, the kept text, a queue that conflicts with itself, a copy of a link its sender took out and the hidden chain row. No property draws a merge of two pages.
