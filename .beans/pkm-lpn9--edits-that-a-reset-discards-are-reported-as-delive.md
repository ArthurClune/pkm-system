---
# pkm-lpn9
title: Edits that a reset discards are reported as delivered
status: completed
type: bug
priority: low
created_at: 2026-12-28T15:17:14Z
updated_at: 2026-12-28T16:19:43Z
---

## Symptom

Reset local data, with pending edits discarded, counts those edits as delivered. Whatever waits on them (undo history, a list's or a table's notice) takes them for saved. The page is read again after the reset, so the screen should be right.

Reproduced on the queue alone by emptying its stored rows, not through a real reset.

## Cause

When the drain finds the stored queue empty it settles every open ticket as delivered (finishAllDeliveries in web/src/sync/opQueue.ts), because a recovery's flush can deliver rows without settling them. A reset that discards also empties the queue.

## Checklist

- [x] A failing test: a reset with discardPending settles the discarded tickets as failed
- [x] The reset says which batches it discarded, and those settle as failed
- [x] Check what undo, the lists and the table cells then say to a user who asked for the discard


## Summary of Changes

Symptom: after Reset local data with "Discard and reset", the discarded edits counted as delivered. A line linked from Unlinked references stayed out of the list, a list's notice still offered to undo the change, and the undo history took a discarded undo for made.

Cause: the queue takes a stored row that goes missing for one the server has, and nothing told it that a reset had dropped the row.

A committed reset now names the rows it dropped (OpQueue.settleDiscarded). Their tickets fail with WriteDiscardedError, except that one the server acked is delivered, and one still being sent waits for its answer. The rule is in docs/architecture/sync-recovery.md, runRecovery, with its cases in the contract under Reset, rebase and file replacement.

What the user sees after a discard: a table cell goes back and its notice goes, a list change leaves the undo history and its notice goes, and a link returns to the list. None says that a write failed, since the user asked for it.

An edit whose POST the server took, but whose answer was lost, is also called discarded. The page is read again after the reset, so the screen is right.
