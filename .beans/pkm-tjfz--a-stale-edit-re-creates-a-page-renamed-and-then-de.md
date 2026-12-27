---
# pkm-tjfz
title: A stale edit re-creates a page renamed and then deleted
status: todo
type: bug
created_at: 2026-12-27T15:15:59Z
updated_at: 2026-12-27T15:15:59Z
---

An offline device's edit can bring back a deleted page, empty, under the name it had been renamed to.

## Steps

1. A block links `[[A]]`. A device holds it and goes offline.
2. Rename A to C, type something else over the block, then delete C.
3. The device sends an edit of the old text, with its old `seen_seq`.

The edit is replayed to `[[C]]`, and page C exists again. Expected: the link goes plain, as a link to a page deleted since does.

## Cause

The delete rewrote nothing in the block, which no longer linked C, so no row carries on from the rename. The stale unlink looks for deleted titles in the text as sent, where the title is still A. `replay_core.stale_unlink_titles` makes the same check for a title that was itself deleted (`store.live_titles`).
