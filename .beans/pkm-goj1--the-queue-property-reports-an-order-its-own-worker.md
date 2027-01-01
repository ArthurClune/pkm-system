---
# pkm-goj1
title: The queue property reports an order its own worker stand-in made
status: completed
type: bug
priority: low
created_at: 2027-01-01T14:37:45Z
updated_at: 2027-01-01T15:29:05Z
---

## Symptom

`proptest/check.sh web --file sync/queue.prop.ts` fails on about one seed in sixty:

    error: order: p1-1 applied after later q-1
    shrunk: past(nothing); holdGate; tabEdit(1, batch); recoveryStart; tabDies(1, lostReply); recoveryEnd; edit(lostReply, storage full)
    replay: --seed 58 --path '9142:0:1:5:1:6:12:11:12:23:25:27:24:22:22:22:22:22'

A batch that another tab kept is put back late and the reply is lost. An edit made here then loses its own reply, has no copy on the device, and reaches the server first.

- [x] Trace the run through the queue
- [x] Decide whether the queue or the property is wrong, and what could be lost
- [x] Fix, with a test
- [x] Replay, unseeded runs, seeds 50 to 70, and the teeth

## Summary of Changes

Symptom: the queue property reported `order: p1-1 applied after later q-1`. The queue was right, and the property's stand-in for the replica worker was wrong.

Cause: the drain's `nextBatch()` was sent before the put-back, and waited for the worker. The stand-in then lost the put-back's reply and the edit's at once, and still answered the older read, with "none left". The edit was in the lane by then, so the lane went first. In the app every queue call has one time limit, so the read has been answered or has timed out before the put-back can time out. The next read is behind the put-back in the worker's line and finds its batch.

Nothing could be lost this way in the app. Had it been possible, the older text would have taken the line with the newer in a conflict copy, and with no copy if the newer edit had put the line back to what the older started from.

Changes:
- `opQueue.putBack.test.ts` runs the real queue and RPC client over a worker that is stuck and then freed at five moments. It fails if `nextBatch()` is given a longer limit than the other calls.
- `queueHarness.ts`: a lost reply ends the drain's earlier reads first. A label with a floor shows that this is reached.
- `queueTeeth.prop.ts`: a mutant whose read misses a put-back that timed out is caught by the order rule. `disarm` now resets `latePutFirst`, which had stayed on for every later mutant.
- The rule is in docs/architecture/contracts/sync-recovery.md, The in-memory fallback lane and Putting it back.
