---
# pkm-rn4q
title: An edit held in memory can be sent while a recovery or repair holds the queue
status: todo
type: bug
priority: low
created_at: 2026-12-28T15:17:14Z
updated_at: 2026-12-28T15:17:14Z
---

## Symptom

An edit that could not be stored waits in memory. If the replica's worker dies just as a recovery or a rejected batch's repair takes the queue, the edit is sent at once. It can reach the server ahead of the repair of a batch that it depends on. It is also tried while offline, which only fails.

Reproduced on the queue alone, in a scratch test of the sync design review. Not seen in the app. It is rare: the worker has to die while the drain waits on it.

## Cause

In runDrain (web/src/sync/opQueue.ts) the barrier is checked after nextBatch() answers, but not when it throws. The catch goes back to the top of the loop, where the branch for a replica that is gone posts the lane's head without asking terminalReason. The rule that a held barrier stops the ordinary drain is in docs/architecture/sync-recovery.md, The recovery barrier.

## Checklist

- [ ] A failing test in opQueue.test.ts: nextBatch() rejects as session-fatal while an owner holds the barrier, and nothing is posted. The same offline
- [ ] The barrier is checked at the top of the loop
- [ ] The queue property reaches a worker that dies during that read, with a floor and a mutant
