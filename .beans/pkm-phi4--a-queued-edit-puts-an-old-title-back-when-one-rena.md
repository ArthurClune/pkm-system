---
# pkm-phi4
title: A queued edit puts an old title back when one rename happened twice
status: completed
type: bug
created_at: 2026-12-27T15:15:59Z
updated_at: 2026-12-27T15:15:59Z
---

Two edits of one block queued offline. The first is right, and the second lands with a page's old title, which makes that page again, empty.

## Steps

1. A block reads `see [[A]] and [[B]]`, and a device goes offline with it.
2. Rename A to M, B to B2, M back to A, B2 to B3, A to M again, then M to C.
3. The device sends `see [[A]]`, then `see [[A]] x`.

The first edit reads `see [[C]]`. The second read `see [[A]] x`; expected `see [[C]] x`.

## Checklist

- [x] Failing test
- [x] Fix, in the server and the model
- [x] Checks

## Summary of Changes

- Symptom: the second of two queued edits puts a renamed page's old title back, and the page with it.
- Cause: the first edit's rewrite chain takes the rename A to M twice. `replay_core.rewrite_chain` replays the rows it is about to record, to see that they reach the written text, but it read them oldest first. Rows sharing a hash pair are one step, so that walk stopped half-way, and the chain was dropped. Read newest first, as the next edit reads them, the rows reach the text.
- The rule did not change: docs/architecture/contracts/write-path.md § Conflicts, the `rewrite_effects` table. The property model had the same order and is fixed too. The `typed_back` property found it.
