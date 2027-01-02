---
# pkm-7v98
title: The refused-change banner stays after Retry when the change's row is gone
status: todo
type: bug
priority: deferred
created_at: 2027-01-01T16:21:41Z
updated_at: 2027-01-02T09:50:51Z
---

The server refuses a stored batch, marking its row as refused fails, and a reset of local data has dropped the row. The banner offers Retry and "Discard rejected change". Retry finds no row, lifts the hold and sends the edits that waited, but the banner stays up although nothing is left to repair. Until Retry, later edits are stored and not sent, and reconnecting does not change that. No text is lost. Rare: it takes a discarding reset and a failed mark together.

- [ ] Clear the problem when the mark of the only refused batch finds no row (`onPoisonMarkUnmatched`)
- [ ] A unit test beside `session.droppedRow.test.ts`

Deferred by Arthur on 2027-01-02.
