---
# pkm-3xp1
title: After a reload, a page shows a block's old text until a queued edit is delivered
status: todo
type: bug
priority: normal
created_at: 2026-12-24T17:28:53Z
updated_at: 2026-12-24T17:56:24Z
---

Type into a block on a slow connection, and reload before the edit is delivered. The page shows the block without the new words until the queued edit reaches the server. Typing into it there starts from the old text, so the server puts one of the two versions under a [[conflict]] header.

Reproduced in Chromium with every POST to /api/ops failing: six seconds after the reload the page still showed the old text.

## Cause

A page opened while a change to it waits is read from the replica, which holds the change (docs/architecture/frontend-editor.md). The sessions know of a waiting change only through the writes of this page load (track in web/src/outline/outlineSessions.ts), so one an earlier page load left is not counted, and the page is read from the server.

pkm-rpxk had the same cause in the todo feed. Its fix gives each leftover batch a ticket at startup (adoptLeftovers in web/src/sync/opQueue.ts), told through subscribeLocal. The ticket names no page, since a stored row keeps no scope. Most stored text edits carry their page_title, but a delete does not, so the outline still has to work out which pages a leftover touches.

- [ ] A browser test: edit, reload with deliveries failing, and the page shows the edit
- [ ] A page with a leftover change waiting is read from the replica
- [ ] The page-read property suite draws a reload with a change waiting
