---
# pkm-m8rc
title: Text typed into a line after the local database dies lands behind its older text, and the page stays on Loading
status: todo
type: bug
priority: normal
created_at: 2027-01-01T14:41:08Z
updated_at: 2027-01-01T16:04:44Z
---

## Symptom

Both need the replica's worker to die while an edit it has stored is not yet on the server.

Neither text is lost. **The line ends with the older text, and the newer one is kept in a conflict copy on the day's note.** Nothing on screen says so.

- **Text leaves its line.** What is typed afterwards into that same line, on a page that is still open, is gone from it after the reload. The line shows the older text. The newer text is on the day's note under a `[[conflict]]` header ("edit to a block the server no longer has" for a new line, "overwritten by" for an old one). The banner says only "Your changes are still being saved to the server." A new line typed then is kept.
- **The page does not load.** Opened from a link in the same page load, it stays on "Loading…" until the app is reloaded.

Where the edit was stored by an earlier page load, its text also goes from the open page as the worker dies, and keys typed into a line that goes with it are lost.

## Cause

Once the worker is known dead, `runDrain` (web/src/sync/opQueue.ts) delivers the in-memory lane alone. The stored rows wait for the next page load, and so reach the server after the newer edits.

| The stored edit | The newer edit arrives first | Then the stored one, after the reload |
|---|---|---|
| makes the line | no such block: skipped, its text goes to the day's note | makes the line with the older text |
| changes an old line | does not find the text it was made on: wins, with a conflict copy | does not find its own either: wins, with the newer text in a conflict copy |

"Loading…" has the same cause. `readSource` (web/src/outline/outlineState.ts) asks only the replica while every waiting write is stored in it, and such a write's delivery is settled by nothing but the queue's end.

The order is written down as accepted: contracts/sync-recovery.md, A local write fails. So the property suites allow it. `overtookAtDeath` and `conflictLane` excuse it in the sync suite, where a fixed scenario pins it. The queue model lets a stored batch wait "for a later session". pageRead does not draw a lost replica while a write made here is stored. The unstored suite never ends a worker under a live page.

## What was seen

In Chromium, with the worker ended by hand:

| The worker | Result |
|---|---|
| ends with an `error` event | as above, for a new and an old line |
| ends with no event | nothing is sent and no banner shows, since each call only times out. The edits have copies on the device, and a reload sends all in order |

No handler in the worker throws outside a promise, and filling its JS heap in Chromium ended the whole page. So no ordinary way to the `error` event in mid-session is known. Not tried on WebKit.

## Proposed fix, to be decided

When the queue finds the replica dead, it moves the batches it knows to be stored and undelivered into the lane, ahead of what is typed later. They keep their batch ids, so the rows left in the file are answered from `applied_batches` at the next page load. They keep their `seen_seq`, or one made before a rename elsewhere would make the old page again. Their tickets are then settled by the delivery, which also ends the wait on "Loading…".

This changes the order in which batches are sent, so it is not built. Whether to build it or to accept the order waits for a decision.

## To settle

- [x] Why a later edit to the stored line is lost, when a new line is kept
- [ ] Whether stored batches go out from memory, ahead of the lane, once the replica is dead
- [ ] Whether those an earlier page load left go too. `forgetLeftoverWrites` takes them off the page today
- [ ] Contract and doc rows, with the property exemptions above taken out and a mutant that leaves the rows behind
- [ ] Whether the page should be read from the server with those writes put on it, as is done for a query. Needed only where delivery stays held: a `poison` or `startup` claim, or a server that refuses for a time
- [ ] A view whose page was renamed elsewhere is held until the reload in this case. With delivery the hold ends by itself: docs/architecture/contracts/frontend-editor.md, A page renamed elsewhere
