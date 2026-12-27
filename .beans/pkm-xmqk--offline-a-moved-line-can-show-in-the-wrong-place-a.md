---
# pkm-xmqk
title: Offline, a moved line can show in the wrong place after a refused write
status: completed
type: bug
priority: low
created_at: 2026-12-27T11:17:01Z
updated_at: 2026-12-27T11:17:01Z
---

## Symptom

A page open on a device with no server in reach, just after a write to it was
refused, can show a line in the wrong place: one that was moved shows one
position too far, and an order that the server never has. The next edit beside
it is planned from that order. A read from the server puts it right. It takes a
write that is stored while the outline repair reads the page, so it is rare.

## Cause

A repair applies the writes that wait to the page it reads. Offline that page
is the replica's, which has the stored ones already. The session left out those
that were stored when it sent the read, but the replica can be asked much
later: the server's request has to give up first, or the socket flaps and the
answer is asked for again. A write stored in between was in the answer, and was
applied to it a second time.

## Checklist

- [x] A repair refuses an offline answer if a write was stored since it asked
- [x] The property suite reaches the case and fails with the bug put back

## Summary of Changes

The outline session reads the page again in that case
(`authoritative-repair` in web/src/outline/outlineState.ts). An answer does not
say which stored writes it has, so it cannot be repaired from. Found by the
page-read property suite: "shown: expected".

Rule: docs/architecture/frontend-editor.md, "Reading a page while a write to
it waits", and its contract, "What a repair epoch does with the answer to a page's read".
