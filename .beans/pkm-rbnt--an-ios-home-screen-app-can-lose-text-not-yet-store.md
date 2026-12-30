---
# pkm-rbnt
title: An iOS home-screen app can lose text not yet stored, with no warning
status: completed
type: bug
priority: normal
created_at: 2026-12-27T16:38:11Z
updated_at: 2026-12-29T20:12:34Z
---

## Symptom

In the app installed on an iPhone or iPad home screen, a line typed while the app is still starting can be gone if the app is closed or reloaded before the local database has opened. Nothing warns, because a home-screen app runs no beforeunload listener. Read from the code, not yet reproduced on a device.

## What protects text there today

- Hiding the app flushes the open draft into a batch (`visibilitychange` in `useOutline.ts`). The batch still waits for the replica, so while that is opening it is only in memory.
- An app that is hidden and comes back carries on and stores it. One that is killed, or reloaded by a button of its own, does not.

## Options

1. A reload the app makes (`cleanReload.ts`, the banner's Reload) flushes the drafts and waits, with a limit, for `sync.settled()` first. Small. Does not cover a kill.
2. Write each batch not yet stored to localStorage under its batch id, and put it back at the next start. The server replays a batch id it has seen, so a second copy is harmless there. Covers a kill, and on a desktop replaces the warning with text that is kept. The write is made as the text changes, not on `visibilitychange`, so it needs no event.
3. A small separate store for waiting batches that opens before the replica. The same questions as 2, and more code.

Option 2 is the one that keeps the text, and is what was built. The design is `docs/superpowers/specs/2026-12-29-unstored-copy-design.md`.

## Checklist

- Not done: losing text in the app itself on a device. The fix does not depend on it, because the copy is written as the text is typed, whatever the replica is doing. What a device had to show is that the write is kept. It was, for an app swiped away (below).
- [x] Choose an option: 2

## One design for three beans

Option 2 also fixes pkm-jt6q (WebKit loses text sent to the worker just before a reload) and settles pkm-iaop (a half-typed link saved when the page stays).

Whether a late localStorage write is kept was tried on 29 December, with a throwaway page that wrote a rising number every 40 ms:

| What went | Kept |
|---|---|
| WebKit on a Mac: the page reloaded, or its process killed | every write |
| WebKit on a Mac: every process killed, 0.7 s after the last write | every write |
| WebKit on a Mac: every process killed while still writing | all but the last few tenths of a second |
| a home-screen app on an iPhone, swiped away while writing, twice | every write |

## Summary of Changes

**Symptom.** A line typed while the app was starting, or while its local database was busy, was gone after the app was killed or reloaded. On an iPhone or iPad home screen nothing warned.

**Cause.** An edit was only in the page's memory until the replica's worker had stored it. A page that went took it along.

**Fix.** The page writes each batch and each draft to localStorage as it is made, and removes the entry once the replica or the server has it. A Web Lock held by each page load tells a dead page's entries from a live tab's. The next page load puts a dead one's entries back in the queue, in the order the edits were made. The browser now asks before a reload only about text that could not be copied and a draft the server would refuse, and the banners say which unsent changes are kept on the device.

**Rule.** `docs/architecture/sync-recovery.md` § The copy on the device. The cases and the known limits are in the section of that name in `docs/architecture/contracts/sync-recovery.md`; a draft's are in `docs/architecture/contracts/frontend-editor.md` § Drafts and commit points.

**Not tried.** The finished feature in the app on an iPhone or iPad. An app that iOS froze and then killed by itself was not observed. The killed processes on the Mac, which ran no event, stand in for it. In headless WebKit on a Mac, a line typed before the replica opened arrived once after its tab was closed and after its process was killed, 11 of 11 each.
