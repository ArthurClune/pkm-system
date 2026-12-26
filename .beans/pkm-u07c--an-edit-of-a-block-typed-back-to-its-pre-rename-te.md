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

**Decided.** A base hash equal to the current text's hash skips the walk (`replay_core.edits_current_text`), and `ops_apply` then reads no rows, so such an edit spends none of the batch's replay budget. Every way a row comes to exist was checked:

- A rename, a chain of renames, a page delete or a recorded chain (`rewrite_chain`) leaves the block at a text other than the one its rows start from. The hashes are equal again only once somebody writes the old text back, and then the edit is of that text.
- A rename of A to B and back is the one route that returns to the old text with nobody typing it. There the hash cannot tell a current edit from one made before both renames. The walk is skipped, so a stale edit that links B re-creates that page, empty. Walking would silently change a link typed on the current text.

The rule is in `docs/architecture/write-path.md`, "Conflicts", and its cases are in `docs/architecture/contracts/write-path.md`, "Conflicts".

**Tests.** Unit and endpoint cases for the steps above, the CLI's `update`, `update -D` and batch `mark`, and one for the budget. The ops state machine never typed a rewritten text back, so it could not see this. Its offline conflict now does, under a label with a floor, and a mutant in `test_teeth.py` puts the old behaviour back. The floors of that suite were measured again.
