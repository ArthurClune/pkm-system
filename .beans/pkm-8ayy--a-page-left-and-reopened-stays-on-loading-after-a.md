---
# pkm-8ayy
title: A page left and reopened stays on Loading after a rejected write's repair fails once
status: todo
type: bug
priority: normal
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-26T20:03:52Z
---

## Symptom

A page with an unsent write says "Loading…" when it is left and opened again, although the server is healthy. It stays so until a reconnect, Retry in the status banner, or a reload. The text is safe in the queue. Reproduced against a fake server.

## Cause

The server refused a batch, and the one snapshot request of the repair failed. `web/src/sync/replicaCatchUp.ts` gives no answer from the replica while the queue holds `poison`, and a failed repair is not tried again while the socket stays up. Delivery is paused too, so every page typed in from then on joins them.

## Checklist

- [ ] Withhold only the pages the refused batch is scoped to, or answer again once the repair has failed, without showing the refused line as part of the page
- [ ] Check that Retry in the banner frees such a page (read from the code, not clicked)
- [ ] docs/architecture/contracts/frontend-editor.md, and the page-read property suite
