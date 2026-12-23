---
# pkm-u07c
title: An edit of a block typed back to its pre-rename text replays the rename
status: todo
type: bug
priority: normal
created_at: 2026-12-23T18:34:18Z
updated_at: 2026-12-23T18:34:25Z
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
