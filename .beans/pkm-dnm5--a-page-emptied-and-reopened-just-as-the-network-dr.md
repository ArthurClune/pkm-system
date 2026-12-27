---
# pkm-dnm5
title: A page emptied and reopened just as the network drops says Loading until it is opened again
status: completed
type: bug
priority: low
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-27T01:03:24Z
---

## Symptom

The network goes, but the socket still counts as connected. Delete the only line of a page, leave it and open it again: "Loading…" for as long as the client is offline. Leaving and opening it once the socket is known to be down shows the empty page. A page with any block left is not affected. Reproduced against a fake server.

## Cause

The read is put off until a pull succeeds or the writes settle (`useOutlinePageLoad.ts`), and neither can happen offline.

## Checklist

- [x] Run the reads that were put off when the status becomes `reconnecting`
- [x] A unit test with the steps above

## Summary of Changes

Symptom: with the network gone but the socket still counted as connected, a page emptied, left and opened again showed "Loading…" for as long as the client was offline.

Cause: the read was put off until the replica had caught up or the writes had settled, and neither can happen offline. Nothing sent it again when the socket was known to be down.

Fix: the socket's status, as it changes, sends the reads that were put off again. A replica's answer now says whether it is late or offline. An empty page that is offline is shown, unless a write to it waits and this tab knows of a block the replica may lack; that one stays loading until the write settles, because a template must not go above blocks that are there. An offline answer marks the page as one that may lack something, one asked for offline that comes after the reconnect is asked for again, and a repair that runs offline does not replay the writes its answer holds. The editor lease is withdrawn when the tree stops being the page's.

A pull that was waited for can finish just before the socket is known to be down. The read asked before it then still had the page from before it, and as the last word that left "Loading…" on a page whose line had arrived. Such a read asks the replica again (`replicaFetch` in web/src/api/client.ts).

Rule: docs/architecture/frontend-editor.md § Reading a page while a write to it waits; rows in docs/architecture/contracts/frontend-editor.md § Per-title outline sessions.
