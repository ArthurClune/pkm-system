---
# pkm-ck0j
title: A draft taken by another tab can be kept again under its old id
status: scrapped
type: bug
priority: low
created_at: 2026-12-30T05:03:45Z
updated_at: 2027-01-01T10:24:51Z
---

The browser takes a page's lock back, and another tab claims the draft the page had kept. Before the page hears that its lock has gone, the user puts the line back to the text it started from, so the page removes the entry (`remove` in `web/src/sync/unstoredStore.ts` takes the id out of `written`). The lost lock then does not close that id. If the line is typed into again, the later text is kept under the id the other tab has already sent. The server answers an id once, so if the app is killed before the flush, that text is dropped when it is put back.

It takes all four events in that order. A probe showed that the second copy is accepted.

Closing every draft ever written would shut the hole, but would leave ordinary drafts without a copy after a lost lock. A draft that starts again after a removal could take a new id instead.

- [ ] Reproduce it as a unit test of the store
- [ ] Fix it without closing drafts that no other page load can have sent

## Reasons for Scrapping

Accepted, knowing that typed text can be lost. It takes a lost lock, another tab's claim, a line put back to its start, more typing, and the app killed before the flush, in that order.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
