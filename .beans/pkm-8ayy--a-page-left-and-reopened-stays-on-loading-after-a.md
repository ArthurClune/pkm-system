---
# pkm-8ayy
title: A page left and reopened stays on Loading after a rejected write's repair fails once
status: completed
type: bug
priority: normal
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-26T23:56:13Z
---

## Symptom

A page with an unsent write says "Loading…" when it is left and opened again, although the server is healthy. It stays so until a reconnect, Retry in the status banner, or a reload. The text is safe in the queue. Reproduced against a fake server.

## Cause

The server refused a batch, and the one snapshot request of the repair failed. `web/src/sync/replicaCatchUp.ts` gives no answer from the replica while the queue holds `poison`, and a failed repair is not tried again while the socket stays up. Delivery is paused too, so every page typed in from then on joins them.

## Checklist

- [x] Withhold only the pages the refused batch is scoped to, or answer again once the repair has failed, without showing the refused line as part of the page
- [x] Check that Retry in the banner frees such a page (read from the code, not clicked)
- [x] docs/architecture/contracts/frontend-editor.md, and the page-read property suite


## Summary of Changes

**Symptom.** A page with an unsent write said "Loading…" when it was left and opened again, while the banner said "Server rejected a change … Local repair failed" with Retry.

**Cause.** The replica gave no answer while the queue held `poison`, which a failed repair keeps until a reconnect, Retry or a reload. Nothing read the page again when the repair ended either.

**Fix.** The replica answers again as soon as the refused batch is marked, and leaves that batch off the page (`takeOffRefused`): it rewinds the pending batches and replays the ones that are not refused, as every changes window does. Withholding only the pages the batch names was rejected. A later batch can have moved a refused line to another page, and that page would show it. A read is turned away only until the mark lands, and is sent again when a repair starts, fails or ends (`retryPutOffReads`). A pull that leaves its window to the repair no longer counts as having caught the replica up.

The property suite then found a page that kept loading: the replica was behind and had no blocks for it, and a later write put one there. A write made since a read was put off now sends the read again once it is stored.

Rule: `docs/architecture/frontend-editor.md` § Reading a page while a write to it waits; rows in `contracts/frontend-editor.md` § Per-title outline sessions. Retry was checked in the browser (`web/e2e/refused-write.spec.ts`).
