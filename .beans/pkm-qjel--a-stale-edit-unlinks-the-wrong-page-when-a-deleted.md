---
# pkm-qjel
title: A stale edit unlinks the wrong page when a deleted page had taken its name
status: completed
type: bug
priority: normal
created_at: 2026-12-27T03:10:41Z
updated_at: 2026-12-27T20:00:39Z
---

A block's link to a live page becomes plain text when an offline device's edit arrives. The page was renamed while the device was away, and another page then took its old name and was deleted.

## Steps

1. A block reads `see [[A]] and [[B]]`. A device holds it and goes offline.
2. Rename A to C, rename B to A, then delete A. The block reads `see [[C]] and A`.
3. The device sends `see [[A]] and [[B]] x`, with its old `seen_seq`.

The block then reads `see A and A x`; expected `see [[C]] and A x`. The link to C is gone. The overwritten text is kept once under a conflict header, unless the edit adds a link to C (below). Without `seen_seq` the result is right.

## Lost with no copy

`replay_core.drops_retyped_link` counts links, so a link the edit adds to the same page hides the one it loses. Both cases need the links' places, or the right owner for each title, to be told from an edit that loses nothing.

1. The steps above, with the device sending `see [[A]] and [[B]] [[C]]`. The block reads `see A and A [[C]]`, and no copy is kept.
2. A block reads `[[X]] [[Y]]`, and a device holds it. Delete X, type `[[X]] [[Y]]` back, then merge Y into X: the block reads `[[X]] [[X]]`. The device sends `[[X]] [[Y]] also [[Y]]` with its old `seen_seq`. The block reads `X [[X]] also [[X]]`, and no copy is kept. The first link was typed back and is gone.

## Cause

`ops_apply.apply_batch` makes the deleted title plain in the sent text (`replay_core.unlink_stale_text`) before the block's rewrites are replayed over it. In the sent text `[[A]]` means the page now called C, and the rename's row would have said so.

## To decide when fixing

- For each deleted title, which of the two owns the link: the replay, when the walk's first step that names the title renames or unlinks it, or the stale unlink otherwise. `replay_core.drops_retyped_link` answers half of this already.
- The rows recorded for the device's next queued edit start from the sent text and change with it.
- A link typed back after the delete, whose page is then renamed, would follow the rename. Today it goes plain and the text is kept as a conflict, unless the edit adds a link to the same page.
- `own_edits_never_conflict` in `server/tests/props/test_ops_state.py` allows a copy when a link the sender kept went plain, or when the sender swapped a link for one that went plain. With this fixed the first should not happen, and that allowance can go.

## Summary of Changes

- Symptom: an offline edit's link to a renamed page went plain, `see A and A x`, when another page had taken the old name and been deleted. In two cases no conflict copy was kept.
- Cause: the stale unlink made every deleted title plain before the replay, though in the text sent the title could mean a page renamed since.
- Each deleted title in a hashed edit now has one owner (`replay_core.followed_titles`, `stale_unlink_titles`): the replay, when the block's rewrites or the page's age show that the link was not to the page deleted, and the stale unlink otherwise. The rows recorded for the next queued edit name only what the stale unlink made plain.
- A merge into a page the block linked already records that too, in a `retitle` row from the title to itself, so a link typed back is not lost unseen in the merged ones.
- A link typed back whose page is then renamed follows the rename.
- Rule: docs/architecture/write-path.md § Conflicts, with the cases in docs/architecture/contracts/write-path.md § Conflicts and contracts/backend.md § Database.
- `own_edits_never_conflict` now fails when a link the sender kept goes plain, with a copy or without.

- The replay owns a link to a title deleted since only where its steps reach the block's current text. Short of it, a user typed over the block and another page can have the title by now, so the link goes plain and the overwritten text is kept. A link a rename took to another title goes plain too, unless the block links that title now.
- `PageLinks.judge` (server/tests/props/page_links.py) checks which page each link opens, told by the page's row and not its title. It lets a link open another page only where a rename left no record for it: pkm-7h9s and pkm-tjfz. All but one form of those came before this change; pkm-7h9s names it.
