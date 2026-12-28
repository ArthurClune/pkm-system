---
# pkm-lpn9
title: Edits that a reset discards are reported as delivered
status: todo
type: bug
priority: low
created_at: 2026-12-28T15:17:14Z
updated_at: 2026-12-28T15:17:14Z
---

## Symptom

Reset local data, with pending edits discarded, counts those edits as delivered. Whatever waits on them (undo history, a list's or a table's notice) takes them for saved. The page is read again after the reset, so the screen should be right.

Reproduced on the queue alone by emptying its stored rows, not through a real reset.

## Cause

When the drain finds the stored queue empty it settles every open ticket as delivered (finishAllDeliveries in web/src/sync/opQueue.ts), because a recovery's flush can deliver rows without settling them. A reset that discards also empties the queue.

## Checklist

- [ ] A failing test: a reset with discardPending settles the discarded tickets as failed
- [ ] The reset says which batches it discarded, and those settle as failed
- [ ] Check what undo, the lists and the table cells then say to a user who asked for the discard
