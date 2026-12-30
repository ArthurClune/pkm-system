---
# pkm-jt6q
title: WebKit can lose text typed just before a reload, with no warning
status: completed
type: bug
priority: normal
created_at: 2026-12-27T18:04:12Z
updated_at: 2026-12-29T20:13:09Z
---

## Symptom

In WebKit, a line typed and then reloaded within about half a second is sometimes gone, with no question asked. The local database was open and nothing looked wrong.

## Evidence

Playwright WebKit 27.2 with a profile on disk. Each run adds a line, waits 0.4 s, types, and reloads 0 to 510 ms later.

| | Lost, not asked |
|---|---|
| with the guard of pkm-sp63 | 17 of 41, and 7 of 16 in a second set |
| before it (0 and 400 ms) | 14 of 16 |

A trace showed why. After the new line is stored, the replica worker sometimes stops answering: `nextBatch` had no reply for up to about 1 s. The draft is sent to it, WebKit ends the page about 2 ms later, and the worker never runs it. Why the worker stalls is not known, nor whether shipped Safari does the same. One such stall was seen in six typing sessions with no reload.

It is not only WebKit. A worker blocked for 2 s loses a pending draft in Chromium too: 0 of 8 kept, none asked. Blocked for 300 ms, 8 of 8 were kept, and a batch already sent was kept 8 of 8 even at 2 s. No ordinary pull was found that blocks it so long: the slowest single call was 56 ms in Chromium and 81 ms in Firefox, over pulls of up to 12000 blocks.

## Options

1. Treat a replica call unanswered for 100 ms as not keeping up, so the browser asks. Tried in WebKit: no silent loss in 12 runs. Four were lost and all four had asked; two more asked though the text was kept. It warns, and does not keep the text.
2. Option 2 of pkm-rbnt: the page itself writes waiting text to localStorage as it goes, and the next start enqueues it. This cures this bean too, stall or no stall, because it needs nothing from the worker. It covers a batch that was sent and not answered, whose entry stays until the answer. It need not run at beforeunload or pagehide, since the text is written as it changes. The server replays a batch id it has seen, so a batch that was stored after all does no harm. Tried on 29 December: WebKit kept every localStorage write of a page that was reloaded, or whose process was killed, while it was writing every 40 ms.

Option 2 was built, with pkm-rbnt, as one mechanism.

## Checklist

- Not done: trying it in shipped Safari. The fix does not depend on it, because the copy is written before the worker is asked for anything.
- Not done: finding out why the worker stalls after a new line. The fix does not depend on it, because text the worker never ran is put back by the next page load.
- [x] Choose an option with pkm-rbnt: 2

## Summary of Changes

**Symptom.** In WebKit, a line typed just before a reload was sometimes gone, with no question asked. A replica worker blocked for seconds did the same in Chromium.

**Cause.** The text was sent to the replica's worker, and the browser ended the page before the worker ran it. The page counted a batch it had just sent as good as stored, so it did not ask.

**Fix.** The copy on the device of pkm-rbnt. The entry of a batch stays until the worker says that it has stored it.

**Evidence.** Headless WebKit, the worker kept busy for 2 s and the page reloaded at once: 10 of 10 kept, against 0 of 10 with the copy switched off. The stall this bean describes did not come up again when it was tried, with the copy or without (30 of 30 kept each), so the busy worker stands in for it.

**Rule.** `docs/architecture/sync-recovery.md` § The copy on the device, and the section of that name in `docs/architecture/contracts/sync-recovery.md`.
