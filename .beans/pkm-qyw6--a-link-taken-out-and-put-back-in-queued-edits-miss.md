---
# pkm-qyw6
title: A link taken out and put back in queued edits misses a rename
status: in-progress
type: bug
priority: normal
created_at: 2026-12-27T15:15:59Z
updated_at: 2027-01-01T03:30:03Z
---

A device takes a link out of a block offline and puts it back in a later queued edit, for example by undo. If the page was renamed meanwhile, the link comes back with the old title, and the page with it, empty.

## Steps

1. A block reads `see [[A]] and [[B]]`. A device holds it and goes offline.
2. Rename A to C.
3. The device sends `see [[B]]`, then `see [[B]] [[A]]`.

The block then reads `see [[B]] [[A]]`; expected `see [[B]] [[C]]`.

## Cause

`replay_core.rewrite_chain` records a replayed step only when it changed the text. The first edit has no link to A, so its replay of the rename changes nothing and leaves no row, and the second edit, hashed on the first, finds none.

With the title deleted since under another page (rename A to C, B to A, delete A) and an old `seen_seq`, the link goes plain instead. No copy is kept, because the block held no such link when the second edit came.


Shares its cause with pkm-tjfz and pkm-7h9s. pkm-tjfz says how one fix could serve all three.

## Summary of Changes

**Seen as:** a link taken out offline and put back, by undo for example, comes
back with the page's old title, and the old page with it, empty.

**Cause:** an edit that the rename did not change left no note, so the next edit
in the queue had nothing that told it of the rename.

**Fix:** each title of an edit's text is looked up in the record of renames and
deletes (pkm-tjfz), from the position its device had synced to. It no longer
needs a note on the block that names the title.

**The rule:** `docs/architecture/write-path.md`, Bringing a text up to date. What
an op's own step carries on to the next edit is in `contracts/write-path.md`, The
step an op leaves.
