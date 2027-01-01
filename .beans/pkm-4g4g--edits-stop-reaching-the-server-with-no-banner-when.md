---
# pkm-4g4g
title: Edits stop reaching the server, with no banner, when the local database's worker stops answering
status: todo
type: bug
priority: deferred
created_at: 2027-01-01T16:04:52Z
updated_at: 2027-01-01T17:15:42Z
---

## Symptom

The app looks connected and well, but nothing typed reaches the server. No banner shows. It happens when the replica's worker stops answering without an `error` event. It does not end by itself: in Chromium, with the worker ended by hand, nothing was sent in 6.5 minutes, through a socket drop and a reconnect. Only after a reconnect does anything show, "Syncing — N changes pending…", and that stays. Leaving the page raises no question. A reload sends every edit, in order.

A worker that is only busy recovers alone. After 100 s without an answer, everything was sent within a second.

## Cause

Each call to the worker times out after 30 s (`createRpcClient`, web/src/replica/rpc.ts). A time-out is rightly not taken for a dead worker, but nothing adds them up:

- Edits are stored one at a time, so each waits 30 s in turn before it joins the in-memory lane.
- The drain asks for the stored batches first. That times out, so does the count after it, and the drain tries again about a minute later, for ever. The lane is never sent.
- `isStallShaped` (web/src/sync/syncFailures.ts) leaves time-outs out, so "Local sync is stuck" does not come either. That is deliberate: a recovery may hold the worker for longer than 30 s.

## How it can happen

| | Result |
|---|---|
| A page suspended for 50 s and 100 s (Chromium, process stopped) | the worker goes on; no fault. A call in flight times out falsely on waking |
| A second tab | fails with an error and its banner; edits are sent |
| The wasm file never arrives | hangs; after 30 s "Checking rejected changes failed: … timed out" shows, and no edit is sent |
| The worker closed or ended by the browser, without an event | this fault; not seen to happen by itself |
| Sleep and wake on a real iPad | unknown: the simulator does not suspend Safari |

Once the database is open, the worker's own code never waits except for a recovery hold, which expires. So a hang then needs a fault in the browser or in the file system under it.

## Why it is deferred

Decided by Arthur on 2027-01-01. It has not been seen to happen by itself, nothing is lost, and a reload sends everything. Take it up on a sighting in real use: edits that do not reach another device, with no banner, until a reload. An iPad after sleep is the case to watch.

## Proposed fix, if it is taken up

Tell the user when edits wait, the app is connected, nothing holds delivery, and the count of unsent changes has not fallen for a minute. The banner offers Reload, and goes as soon as an edit is delivered. Count checks, not time, so that a sleep adds one check at most. No order of sending changes.

A trial of this worked in the browser for a dead worker and for a busy one. It is about 75 lines of product code, and its state needs property tests. pkm-0htf dropped a similar banner, partly because the pending count was thought to be on screen already. It is not while the app is connected.

## To do

- [x] What happens past the first time-outs, and whether it ever ends by itself
- [x] How it can happen in real use, as far as it can be tried without a real iPad
- [x] Decide on the banner: deferred. Its wording and the minute are open
- [ ] The user is told within a reasonable time, with the Reload that cures it, and a worker that is only slow raises no false alarm
- [ ] Property tests for the new state
