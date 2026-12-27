---
# pkm-sp63
title: Text typed while the app is still starting is not guarded against a reload
status: completed
type: bug
priority: high
created_at: 2026-12-27T00:30:21Z
updated_at: 2026-12-27T18:04:12Z
---

## Symptom

Open the app and type a line as soon as the page shows, then reload within about half a second. The browser gives no warning, and the line can be gone: neither on the server nor on screen. It lasts as long as the local database takes to open, so a slow connection makes it longer.

## Evidence

Found in the review of pkm-40nw, in Chromium. A line typed as soon as the note showed, then a reload made by the app: lost in 3 of 4 runs. Typed 500 ms or more later: 0 of 12. With the sqlite wasm held for 9 s: lost 1 of 1, and a synthetic beforeunload was let through. Not yet tried with the browser's own reload button.

## Cause

`unsentInMemory` in `web/src/sync/opQueue.ts` counts only the in-memory lane. A batch that waits for the replica to store it (`persistChain`) is not counted, so `useUnloadGuard` arms no beforeunload listener.

## Checklist

- [x] Reproduce with the browser's own reload, the wasm held
- [x] A batch not yet stored counts as unsent, and stops counting once it is stored
- [x] No warning on an ordinary reload with nothing at risk
- [x] The sync property model covers it, with a mutant
- [x] Consider an iOS home-screen app, which runs no beforeunload listener

## Summary of Changes

Symptom: a line typed while the app was still starting was gone after a reload, with no warning. With the wasm held it was lost every time, by the browser's own reload and by one the app makes.

Cause: the unload guard counted only the in-memory lane. A batch waiting for the replica to store it was not counted, and neither was a draft still in its half-second debounce. The second gap was there with the replica open too: a browser reload right behind the last key lost the line in 13 of 15 runs, because the flush at `visibilitychange` came behind another write and was never sent to the worker.

Fix: the queue says when a batch is only in this tab (`atRisk`), and the guard asks while one is. It stays silent for a single batch already sent to a ready replica, which is stored even as the page goes. A pending draft is saved at `beforeunload` when nothing is ahead of it. Otherwise the browser asks and the draft is left alone. `sync/unloadGuard.ts` now owns the page's one beforeunload listener; the refused drafts use it too.

`unsentInMemory`, which the banners name, still counts only the lane.

Rule: docs/architecture/sync-recovery.md, "The in-memory fallback lane", and its contract; docs/architecture/contracts/frontend-editor.md, "Drafts and commit points". Tests: web/e2e/early-typing.spec.ts, and the queue and draft property suites with a mutant for each side.

A home-screen app on iOS runs no beforeunload listener, so nothing changes there: pkm-rbnt.

## Round 2, after review

Symptom: typing without a pause under the "Repairing local state" banner, then reloading, lost everything since the last half-second pause, unasked. Cause: the replica's mode stays ready while a recovery holds it, so the draft was sent to a worker that would not store it. `OpQueue.keepsUp` now says no while the `recovery` claim is held, and a draft and a sent batch are both judged by it. The `poison` claim does not count: it outlives a failed repair, and the replica stores as usual then.

A sent batch is not always stored in WebKit: pkm-jt6q. A half-typed link can be saved when the page stays: pkm-iaop.
