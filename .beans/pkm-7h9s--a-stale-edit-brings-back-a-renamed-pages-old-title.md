---
# pkm-7h9s
title: A stale edit brings back a renamed page's old title
status: in-progress
type: bug
priority: normal
created_at: 2026-12-27T17:37:24Z
updated_at: 2027-01-01T03:30:03Z
---

A user types in a block, and a page it links is then renamed. An offline device's edit of the older text puts the old title back in the link, and with it an empty page of that name. If another page has taken the old title, the link opens that one instead.

## Steps

1. A block reads `see [[A]]`. A device holds it and goes offline.
2. Type `see [[A]] typed` over it, then rename A to B. The block reads `see [[B]] typed`.
3. The device sends `see [[A]] x`.

The block then reads `see [[A]] x`, page A exists again, empty, and `see [[B]] typed` is kept under a conflict header. Expected: `see [[B]] x`, with the same copy.

A link the edit itself adds has the same fault: a block reads `see`, A is renamed to B, and the device sends `see [[A]]`.

## The replay goes on by an older rename

1. As above, but rename A to B, back to A, and to B again. Then type something else over the block.
2. The device sends `see [[A]] x`.

The block reads `see [[A]] x`; expected `see [[B]] x`. The replay takes the newest rewrite from each text, and each once. The first and third renames are one step, so it goes A to B, then B to A by the second, and ends there. It stops at the right place only when the block still holds that text.

## Cause

A rename is recorded per block, from the hash of the text the block held (`block_rewrites`). The edit's base never held the renamed link, so no row from its hash names the rename.

## What the tests allow

`PageLinks.judge` in server/tests/props/page_links.py lets a link open another page only when a rename moved its page and no record says where the link went. These two cases are its first two; pkm-tjfz is the third. A fix takes its case out of that list.

pkm-tjfz and pkm-qyw6 share the cause. pkm-tjfz says how one fix could serve all three.


## After another page's delete

One form of the first case is worse than before pkm-qjel, which made the edit's link plain.

1. A block reads `see [[A]]`. A device holds it and goes offline.
2. Rename A to D, rename B to A, then delete A.
3. Type `see [[D]] and [[F]]`, then rename D to E, and F to D. The block reads `see [[E]] and [[D]]`.
4. The device sends `see [[A]] x` with its old `seen_seq`.

The block then reads `see [[D]] x` and opens the page that was F. Plain text was the safer wrong answer; the right one is `[[E]]`. The overwritten text is kept either way. If the block has no other link that ends up as `[[D]]`, the edit's link goes plain, as before (`replay_core.stale_unlink_titles`).

## Summary of Changes

**Seen as:** an offline device syncs, and a renamed page's old title is back in a
link, with an empty page of that name, or the link opens another page that has
taken the title.

**Cause:** two. A rename was noted against the text the block held, so an edit of
a text that someone had typed over, or one that added the link, found no note.
And the walk through the block's notes could go back in time, from the third of
three renames to the second.

**Fix:** the record of renames and deletes says where a title went, whatever the
block held (pkm-tjfz). The notes carry journal positions, and the walk takes a
step only if it starts no earlier than the last one ended.

**The rule:** `docs/architecture/write-path.md`, Bringing a text up to date, and
The walk. The case under "After another page's delete" is followed the same way.
