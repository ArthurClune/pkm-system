---
# pkm-rbnt
title: An iOS home-screen app can lose text not yet stored, with no warning
status: in-progress
type: bug
priority: normal
created_at: 2026-12-27T16:38:11Z
updated_at: 2026-12-29T15:45:55Z
---

## Symptom

In the app installed on an iPhone or iPad home screen, a line typed while the app is still starting can be gone if the app is closed or reloaded before the local database has opened. Nothing warns, because a home-screen app runs no beforeunload listener. Read from the code, not yet reproduced on a device.

## What protects text there today

- Hiding the app flushes the open draft into a batch (`visibilitychange` in `useOutline.ts`). The batch still waits for the replica, so while that is opening it is only in memory.
- An app that is hidden and comes back carries on and stores it. One that is killed, or reloaded by a button of its own, does not.

## Options

1. A reload the app makes (`cleanReload.ts`, the banner's Reload) flushes the drafts and waits, with a limit, for `sync.settled()` first. Small. Does not cover a kill.
2. On `visibilitychange` to hidden, write each batch not yet stored to localStorage under its batch id, and enqueue it at the next start. The server replays a batch id it has seen, so a second copy is harmless there. Covers a kill, and on a desktop could replace the warning with text that is kept. To settle first: order against stored rows, two tabs, a batch the server rejects, the size limit, and removing the copy once the row is stored.
3. A small separate store for waiting batches that opens before the replica. The same questions as 2, and more code.

Option 2 is the one that keeps the text. It changes the queue's startup, so it needs a design and property tests.

## Checklist

- [ ] Reproduce on a device: type during a slow start, then close the app
- [ ] Choose an option

## One design for three beans

Option 2 should also cure pkm-jt6q (WebKit loses text sent to the worker just before a reload) and could settle pkm-iaop (a half-typed link saved when the page stays). For pkm-jt6q it must also run at beforeunload or pagehide, and cover a batch that was sent and not answered. Whether WebKit keeps a localStorage write made that late has not been tried.
