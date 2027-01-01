---
# pkm-7ygk
title: The queue property waits for a refused batch that has no row left to repair
status: completed
type: bug
priority: low
created_at: 2027-01-01T15:51:28Z
updated_at: 2027-01-01T16:17:26Z
---

## Symptom

Run through `runQueueExample`, six commands end with

    not quiescent after 60 rounds: in flight none, rebases 0, reads 0, rows 0, lane 0, held poison

    edit(ok, bad, mark fails); recoveryStart; resetEnd; edit(ok, bad); recoveryStart; recoveryFlush

The server refuses a stored batch whose row a reset has dropped, and its poison mark fails. A second batch is then refused in the next recovery's leased flush.

- [x] Trace it, and decide whether the queue or the property is wrong
- [x] Show it with the real session, worker and database
- [x] Fix, with a mutant that shows a hold really left is caught
- [x] The six commands, seeds, unseeded runs and the teeth

## Summary of Changes

Symptom: the queue property reported `not quiescent after 60 rounds: ... held poison`. The hold was the model's own. The queue had released its claim, and the app does the same.

Cause: one marking round took both refused batches. The first had no row left, and the second's mark succeeded, so a repair ran and released `poison`. The model let a refused batch go only when its row was deleted, or when a whole round found no row. So it waited for the first for ever.

Changes:
- `queueModel.ts`, `noteNoRow`: a batch whose mark finds no row stops counting while another refused batch holds the claim. Alone, it still waits for the round's end.
- `queueTeeth.prop.ts`: the six commands are a fixed example, since the generator seldom draws the case. A mutant that keeps the claim after such a repair fails it with `release: poison still held by the queue`.
- `session.droppedRow.test.ts`: the same case over the real session, worker handlers and database. The claim goes, no row is left and a later edit is sent.
- The failure message says that the holders it lists are the model's.
- The rule is in docs/architecture/contracts/sync-recovery.md, A batch the server rejects.
