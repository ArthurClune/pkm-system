---
# pkm-dnm5
title: A page emptied and reopened just as the network drops says Loading until it is opened again
status: todo
type: bug
priority: low
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-24T05:28:23Z
---

## Symptom

The network goes, but the socket still counts as connected. Delete the only line of a page, leave it and open it again: "Loading…" for as long as the client is offline. Leaving and opening it once the socket is known to be down shows the empty page. A page with any block left is not affected. Reproduced against a fake server.

## Cause

The read is put off until a pull succeeds or the writes settle (`useOutlinePageLoad.ts`), and neither can happen offline.

## Checklist

- [ ] Run the reads that were put off when the status becomes `reconnecting`
- [ ] A unit test with the steps above
