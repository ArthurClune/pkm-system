---
# pkm-rn4q
title: An edit held in memory can be sent while a recovery or repair holds the queue
status: completed
type: bug
priority: low
created_at: 2026-12-28T15:17:14Z
updated_at: 2026-12-28T15:56:12Z
---

## Symptom

An edit that could not be stored waits in memory. If the replica's worker dies just as a recovery or a rejected batch's repair takes the queue, the edit is sent at once. It can reach the server ahead of the repair of a batch that it depends on. It is also tried while offline, which only fails.

Reproduced on the queue alone, in a scratch test of the sync design review. Not seen in the app. It is rare: the worker has to die while the drain waits on it.

## Cause

In runDrain (web/src/sync/opQueue.ts) the barrier is checked after nextBatch() answers, but not when it throws. The catch goes back to the top of the loop, where the branch for a replica that is gone posts the lane's head without asking terminalReason. The rule that a held barrier stops the ordinary drain is in docs/architecture/sync-recovery.md, The recovery barrier.

## Checklist

- [x] A failing test in opQueue.test.ts: nextBatch() rejects as session-fatal while an owner holds the barrier, and nothing is posted. The same offline
- [x] The barrier is checked at the top of the loop
- [x] The queue property reaches a worker that dies during that read, with a floor and a mutant


## Summary of Changes

Symptom: with the replica's worker dying during the drain's read, an edit held in memory was posted while a recovery or a rejected batch's repair held the queue, or while the socket was down.

Cause: the drain asked the barrier after a read that answered, and not after one that threw.

The drain now asks the barrier at the top of its loop, which covers the start of a run, each delivered batch and a read that threw. That replaces three separate checks. The check after a read that answers stays. The rule is in docs/architecture/sync-recovery.md, The recovery barrier, and its contract table.

The queue property has a worker that dies, with floors on dying during the drain's read while an owner holds the queue or the socket is down. Its model also refuses any POST of the drain's while offline. Two mutants put the bug back.
