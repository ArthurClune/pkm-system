---
# pkm-tjfz
title: A stale edit re-creates a page renamed and then deleted
status: in-progress
type: bug
priority: normal
created_at: 2026-12-27T15:15:59Z
updated_at: 2027-01-01T03:30:03Z
---

An offline device's edit can bring back a deleted page, empty, under the name it had been renamed to.

## Steps

1. A block links `[[A]]`. A device holds it and goes offline.
2. Rename A to C, type something else over the block, then delete C.
3. The device sends an edit of the old text, with its old `seen_seq`.

The edit is replayed to `[[C]]`, and page C exists again. Expected: the link goes plain, as a link to a page deleted since does.

## Cause

The delete rewrote nothing in the block, which no longer linked C, so no row carries on from the rename. The stale unlink looks for deleted titles in the text as sent, where the title is still A. `replay_core.stale_unlink_titles` makes the same check for a title that was itself deleted (`store.live_titles`).


If another page has taken the name C by then, the link opens that one instead.

## One cause with pkm-7h9s and pkm-qyw6

All three are renames or deletes that no row tells the edit about. A row is keyed by the text the block held, so it says nothing of a link the block did not hold then: a user had typed over it (this bean and pkm-7h9s), or the device had taken it out for the moment (pkm-qyw6).

One fix could serve all three. Record each page's renames and merges with their place in the journal, as `page_deletions` does for deletes. A batch's `seen_seq` then says which page each title in its text meant, and what that page is called now, whatever the block held. The replay would still say what else changed in the text. Two limits to settle first:

- A batch without `seen_seq` gets none of this.
- `seen_seq` is the batch's. A queue holding edits from before and after a sync would need one per edit.

The same record would end a cost of the present rule. When a user typed over the block and the title was deleted since, the stale unlink cannot tell a page renamed away and back from another that took the name, so a link to a live page can go plain (docs/architecture/contracts/write-path.md, Conflicts).

`PageLinks.judge` in server/tests/props/page_links.py allows this case. A fix takes it out.

## Summary of Changes

**Seen as:** an offline device syncs, and a deleted page is back, empty, under
the name it had been renamed to.

**Cause:** a rename was noted only on the blocks whose text it changed, and a
delete was looked up by the title as sent. Nothing led from the old title to the
page's last name.

**Fix:** the server records every rename and merge (`page_renames`) beside its
record of deletes. A title in a stale edit is followed through both, so the link
goes plain under the last name the page had. What a block's own rewrites say is
now only how old an edit's text is, and the copies for refs to deleted blocks.

**The rule:** `docs/architecture/write-path.md`, Bringing a text up to date, and
Where a title went; the cases are in `contracts/write-path.md` under the same
names. The allowance in `PageLinks.judge` is gone for an edit that says when its
device synced. What is still accepted is listed in How old a text is.
