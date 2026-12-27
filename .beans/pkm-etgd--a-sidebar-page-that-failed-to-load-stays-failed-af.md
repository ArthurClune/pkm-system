---
# pkm-etgd
title: A sidebar page that failed to load stays failed after the connection is back
status: completed
type: bug
priority: low
created_at: 2026-12-27T09:47:15Z
updated_at: 2026-12-27T09:47:15Z
---

## Symptom

A page in the sidebar whose first read fails, because neither the server nor
this device's own copy can answer, shows "Error: offline: … is unavailable
without a connection" and keeps showing it once the connection is back. Only
closing the panel and opening it again brings the page. The main pane has the
same error, but reads again on a resync.

## Cause

A view whose read failed stopped listening to its session. The main pane was
saved by `useResync`, which the sidebar panel does not use. A repair that read
the page meanwhile brought only blocks, which a view with no page cannot show.

## Checklist

- [x] A failed view reads again when the socket comes back or a repair ends
- [x] It makes no requests otherwise
- [x] A failed view does not keep another view of the page waiting

## Summary of Changes

Such a view stays registered with its session (`whenToldAgain` in
`web/src/outline/outlineSessions.ts`), which tells it when the page may be there
after all. Found by the page-read property suite: "settled: no write waits,
and the page is behind".

Rule: docs/architecture/frontend-editor.md, "Driving a session from a view",
and its contract, "What a view whose own read failed does".
