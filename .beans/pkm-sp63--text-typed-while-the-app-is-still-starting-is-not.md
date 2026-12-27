---
# pkm-sp63
title: Text typed while the app is still starting is not guarded against a reload
status: todo
type: bug
priority: high
created_at: 2026-12-27T00:30:21Z
updated_at: 2026-12-27T00:30:21Z
---

## Symptom

Open the app and type a line as soon as the page shows, then reload within about half a second. The browser gives no warning, and the line can be gone: neither on the server nor on screen. It lasts as long as the local database takes to open, so a slow connection makes it longer.

## Evidence

Found in the review of pkm-40nw, in Chromium. A line typed as soon as the note showed, then a reload made by the app: lost in 3 of 4 runs. Typed 500 ms or more later: 0 of 12. With the sqlite wasm held for 9 s: lost 1 of 1, and a synthetic beforeunload was let through. Not yet tried with the browser's own reload button.

## Cause

`unsentInMemory` in `web/src/sync/opQueue.ts` counts only the in-memory lane. A batch that waits for the replica to store it (`persistChain`) is not counted, so `useUnloadGuard` arms no beforeunload listener.

## Checklist

- [ ] Reproduce with the browser's own reload, the wasm held
- [ ] A batch not yet stored counts as unsent, and stops counting once it is stored
- [ ] No warning on an ordinary reload with nothing at risk
- [ ] The sync property model covers it, with a mutant
- [ ] Consider an iOS home-screen app, which runs no beforeunload listener
