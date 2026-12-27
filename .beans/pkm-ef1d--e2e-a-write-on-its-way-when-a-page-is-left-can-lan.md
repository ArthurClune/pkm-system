---
# pkm-ef1d
title: 'e2e: a write on its way when a page is left can land after the delete'
status: completed
type: bug
created_at: 2026-12-27T00:49:01Z
updated_at: 2026-12-27T00:49:01Z
---

Follow-up to pkm-9mlo. The browser leaves a page before the test deletes it, but a write already on its way at that moment could still be handled after the delete. The server then keeps it, correctly, under a `[[conflict]]` header on today's journal, which later specs open. A full run on a busy machine left one such note.

- [x] One helper that stops the page writing, waits for what it has sent, then leaves
- [x] The scratch fixture, code-edit-font, edit and pdf use it

## Summary of Changes

`web/e2e/leaveApp.ts` stops every open page of the browser context from sending, waits for the server to answer the `POST /api/ops` requests already sent, then goes to `about:blank`. After 10 seconds without an answer it fails with "the server has not answered POST /api/ops" and the start of the request.

The page is stopped by replacing its `fetch`. A route alone is not enough: a request that starts while Playwright is setting up the first route is sent but never reported, and 5 of 200 writes still landed late that way.

With the test server paused for 100 ms around the moment of leaving, late writes went from 25 of 60 to 0 of 300, and to 0 of 400 for a spec with its own route on `/api/ops`.

A page the test has closed itself cannot be waited for. No spec that uses the helper closes one.
