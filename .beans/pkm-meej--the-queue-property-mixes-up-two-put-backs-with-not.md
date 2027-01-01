---
# pkm-meej
title: The queue property mixes up two put-backs with nothing to store
status: completed
type: bug
priority: low
created_at: 2027-01-01T17:09:47Z
updated_at: 2027-01-01T17:09:47Z
---

## Symptom

The queue property reported, on about one seed in forty:

    put back: load 1 is stored, uncalled
    put back: sent nothing, and the claims hold
    lock: the next page load is not given what load 1 kept
    lock: the lock of load 1 is held, left

Two tabs that each kept only a draft the server refuses end during a slow start. An edit of this page is then refused, and a recovery runs.

- [x] Trace it, and decide whether the queue or the property is wrong
- [x] Show it with the real session, worker and database
- [x] Fix, with a mutant that shows that an uncalled put-back is caught
- [x] The nine commands, 40 seeds, and the teeth

## Summary of Changes

The queue was right. It made a call for each claim, showed both drafts, and kept each copy and lock until its notice was dismissed.

Cause: the property told which claim a `putBack` call was for by what it held. A call for a refused draft holds nothing, so two of them look alike, and it took the one claimed first. Here that claim had lost its turn to a poison claim, and the other went ahead of it.

Changes:
- `queuePast.ts`: a call belongs to the claims whose entries the queue read last, as it plans each call when it makes it. What the call holds is still checked against them.
- `queueTeeth.prop.ts`: a mutant says that a put-back with nothing to store is done and makes no call. The nine commands are a fixed example, clean, and with only the second of the two calls left out.
- `session.putBack.test.ts`: the same order over the real session, worker handlers and database.

No rule changed, so the contract did not.
