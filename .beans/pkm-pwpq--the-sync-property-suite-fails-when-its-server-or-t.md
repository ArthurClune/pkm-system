---
# pkm-pwpq
title: The sync property suite fails when its server or the machine is slow
status: completed
type: bug
priority: normal
created_at: 2026-12-27T15:22:18Z
updated_at: 2026-12-27T16:24:43Z
---

## Symptom

`proptest/check.sh web --file sync/sync.prop.ts` fails now and then, and passes
on the same seed. One of two messages:

- "lease held: client C life 1: the worker refused the run's renew as expired
  while the page was running"
- "replica mode: C's first bootstrap failed with the socket up and was not
  retried within 5000ms"

Pausing the test server for 0.6 s every 2 s brings both out.

## Cause

The first: the harness shortens the recovery lease to 400 ms of real time. The
app gives up a silent download long before its lease ends, but the harness
bounds the silence of a paced answer only. So one ordinary answer that took
longer than the lease lost it. A held-up machine did the same.

The second: a first bootstrap whose backoff retry fails offline waits behind the
poison repair that the reconnect reruns. If that repair fails too, both wait for
the banner's Retry or the next connect, as the contract says. `settleReplicas`
excused only a start that was never attempted.

## Checklist

- [x] The lease, its renewal, the paced answers and every "not within" limit
      read one clock that a slow server or machine cannot run out
- [x] Fixed tests: a server, and a machine, slower than the lease
- [x] Settle presses the Retry of a failed repair, then requires the start
- [x] The teeth, the paced labels and their floors still hold
- [x] No failure with the test server paused, at 0.6 s and at 1.5 s

## Summary of Changes

The suite judges time by its own clock (web/src/props/sync/suiteClock.ts). It
stands still while the test server owes an answer or the process gets no turn.
The lease, its renewals, the replica's backoff retry, the paced answers and every
"not within" limit read it. The app takes a clock (web/src/clock.ts) and behaves
as before without one.

`settleReplicas` presses the Retry of a failed repair, as it does for a failed
mark, and then requires the start.

The first paused runs also showed that two reach floors ("settle: first
start owed a retry", "Edit refused: read-only, mode starting") fell with the
machine's speed. Putting the replica's backoff on the clock fixed that.

Rule: docs/architecture/checks.md, "Property gate", and
docs/architecture/contracts/sync-recovery.md, "A batch the server rejects".
