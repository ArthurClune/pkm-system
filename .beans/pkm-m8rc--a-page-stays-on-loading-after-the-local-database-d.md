---
# pkm-m8rc
title: Text typed into a line after the local database dies lands behind its older text, and the page stays on Loading
status: scrapped
type: bug
priority: normal
created_at: 2027-01-01T14:41:08Z
updated_at: 2027-01-01T17:16:40Z
---

## Symptom

Both need the replica's worker to die while an edit it has stored is not yet on the server.

Both texts reach the server, save in the case at the end of this section. **The line ends with the older text, and the newer one is kept in a conflict copy on the day's note.** Nothing on screen says so.

- **Text leaves its line.** What is typed afterwards into that same line, on a page that is still open, is gone from it after the reload. The line shows the older text. The newer text is on the day's note under a `[[conflict]]` header ("edit to a block the server no longer has" for a new line, "overwritten by" for an old one). The banner says only "Your changes are still being saved to the server." A new line typed then is kept.
- **The page does not load.** Opened from a link in the same page load, it stays on "Loading…" until the app is reloaded.

**Words can be lost in one narrow case.** Where the edit was stored by an earlier page load, its text goes from the open page as the worker dies. If that edit made the line, the line goes too, and keys typed into it after that are neither sent nor kept on the device.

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

## The fix that was not built

On finding the replica dead, the queue could move the batches it knows to be stored into the lane, ahead of what is typed later, under the ids and with the `seen_seq` they have. Their delivery would also end the wait on "Loading…".

## Reasons for Scrapping

Accepted as it is (Arthur, 2027-01-01). Nothing was built.

- **What happens to each text.** The line ends with the older text. The newer one is in a conflict copy on the day's note, unless it had put the line back to the text the older one started from. Keys typed into a new line that an earlier page load left, and that goes as the worker dies, are lost.
- **The page that stays on "Loading…"** has the same cause, and is accepted with it. A reload ends it and sends the edit.
- **No ordinary way for the worker to end in mid-session was found.** Tried in Chromium only. Safari, and an iPad after sleep, are untested.
- **The fix would change the order in which batches are sent**, which is too much for a fault not seen in use.

The limit is stated in docs/architecture/sync-recovery.md, Rows left in a replica that died. The hold on a view whose page was renamed elsewhere stays (`isHeld`, web/src/outline/outlineSessions.ts).

**Reopen it on a sighting in real use:** the banner "Working online only — offline editing is unavailable for now" in the middle of a session, followed by a line that went back to older text after a reload, a `[[conflict]]` copy of words just typed, or a page that stayed on "Loading…".
