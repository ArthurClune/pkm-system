---
# pkm-qjel
title: A stale edit unlinks the wrong page when a deleted page had taken its name
status: todo
type: bug
created_at: 2026-12-27T03:10:41Z
updated_at: 2026-12-27T03:10:41Z
---

A block's link to a live page becomes plain text when an offline device's edit arrives. The page was renamed while the device was away, and another page then took its old name and was deleted.

## Steps

1. A block reads `see [[A]] and [[B]]`. A device holds it and goes offline.
2. Rename A to C, rename B to A, then delete A. The block reads `see [[C]] and A`.
3. The device sends `see [[A]] and [[B]] x`, with its old `seen_seq`.

The block then reads `see A and A x`; expected `see [[C]] and A x`. The link to C is gone. The overwritten text is kept once under a conflict header. Without `seen_seq` the result is right.

## Cause

`ops_apply.apply_batch` makes the deleted title plain in the sent text (`replay_core.unlink_stale_text`) before the block's rewrites are replayed over it. In the sent text `[[A]]` means the page now called C, and the rename's row would have said so.

## To decide when fixing

- For each deleted title, which of the two owns the link: the replay, when the walk's first step that names the title renames or unlinks it, or the stale unlink otherwise. `replay_core.drops_retyped_link` answers half of this already.
- The rows recorded for the device's next queued edit start from the sent text and change with it.
- A link typed back after the delete, whose page is then renamed, would follow the rename. Today it goes plain and the text is kept as a conflict.
- `own_edits_never_conflict` in `server/tests/props/test_ops_state.py` allows a copy when the edit cost the block a link. With this fixed it may be able to allow none.
