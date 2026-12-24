---
# pkm-bjjk
title: A page keeps the old text of a block whose delete was refused, when another device edits it meanwhile
status: completed
type: bug
created_at: 2026-12-24T00:14:07Z
updated_at: 2026-12-24T00:14:07Z
parent: pkm-1aqj
---

## Symptom

Delete a block. The server refuses the delete, and while the page is being read again another device edits that block. The page comes back with the block's old text, and shows it until the next read.

## Cause

The outline still lacked the block, so the other device's batch changed nothing in it, and `transitionOutline` left the revision where it was. The read sent before the batch then looked fresh and was adopted, and the batch was lost. Found by the page-read property.

## Rule

`docs/architecture/contracts/frontend-editor.md` § Per-title outline sessions, the row for a tree that shows a refused write.

- [x] Reproduce in the reducer
- [x] A batch heard while the tree shows a refused write moves the revision

## Summary of Changes

`OutlineState.showsRefused` is set when a write is refused and cleared when a read is adopted. While it is set every batch heard moves the revision, so a read sent before it is not adopted.
