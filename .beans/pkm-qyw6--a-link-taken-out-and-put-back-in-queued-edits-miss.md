---
# pkm-qyw6
title: A link taken out and put back in queued edits misses a rename
status: in-progress
type: bug
priority: normal
created_at: 2026-12-27T15:15:59Z
updated_at: 2026-12-30T12:47:45Z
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
