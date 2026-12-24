---
# pkm-3xp1
title: After a reload, a page shows a block's old text until a queued edit is delivered
status: completed
type: bug
priority: normal
created_at: 2026-12-24T17:28:53Z
updated_at: 2026-12-24T19:10:52Z
---

Type into a block on a slow connection, and reload before the edit is delivered. The page shows the block without the new words until the queued edit reaches the server. Typing into it there starts from the old text, so the server puts one of the two versions under a [[conflict]] header.

Reproduced in Chromium with every POST to /api/ops failing: six seconds after the reload the page still showed the old text.

## Cause

A page opened while a change to it waits is read from the replica, which holds the change (docs/architecture/frontend-editor.md). The sessions know of a waiting change only through the writes of this page load (track in web/src/outline/outlineSessions.ts), so one an earlier page load left is not counted, and the page is read from the server.

pkm-rpxk had the same cause in the todo feed. Its fix gives each leftover batch a ticket at startup (adoptLeftovers in web/src/sync/opQueue.ts), told through subscribeLocal. The ticket names no page, since a stored row keeps no scope. Most stored text edits carry their page_title, but a delete does not, so the outline still has to work out which pages a leftover touches.

- [x] A browser test: edit, reload with deliveries failing, and the page shows the edit
- [x] A page with a leftover change waiting is read from the replica
- [x] The page-read property suite draws a reload with a change waiting

## Summary of Changes

A page now shows, and is edited on top of, the changes an earlier page load left in the queue, as soon as local storage can answer. Before that it shows the server's old text, as the Todos page does.

- The session tells the outlines of each leftover once the replica is ready (`trackLeftoverWrite`). Told earlier, a page would have no source and say "Loading…" until delivery.
- An outline finds its own leftovers by the page an op names, by the blocks of its tree or of an answer, and by the blocks of the leftovers already found. A page they are on is read from the replica, under the existing rules.
- Rules: docs/architecture/frontend-editor.md § Reading a page while a write to it waits, and docs/architecture/contracts/frontend-editor.md § Per-title outline sessions.
- If local storage is lost for the session, the leftovers are forgotten and every page is the server's again. Otherwise a page one is on would say "Loading…" until a reload (`forgetLeftoverWrites`).
- The page-read property suite draws leftovers told of at any point, delivered or refused, with mutants for each rule.

Also fixed, older than this bean and found by the same suite: when the replica refused an edit (a text past the limit), the page was read again, and another edit delivered while that read was out vanished from the page until its next read.

Not covered: a block edited before local storage is ready, just after the reload, still starts from the server's old text. And if reading the queue at startup fails (`adoptLeftovers` returns none), the old behaviour remains for that page load.
