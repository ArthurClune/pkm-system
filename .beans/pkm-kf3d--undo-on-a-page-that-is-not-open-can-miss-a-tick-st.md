---
# pkm-kf3d
title: Undo on a page that is not open can miss a tick still on its way, and leave a conflict copy
status: todo
type: bug
priority: low
created_at: 2026-12-24T00:40:12Z
updated_at: 2026-12-24T00:40:12Z
parent: pkm-1aqj
---

## Symptom

Edit a todo's words on its page and leave the page. Tick the todo in the Todos page or the due strip, and press Cmd-Z before the tick has reached the server. Cmd-Z undoes the last outline edit, which is the edit of the words. It is sent as an edit of the text from before the tick, so the server takes it for a conflict with the tick and saves a copy under a `[[conflict]]` header, though nobody else edited the block.

Worked out from the code, not reproduced. It needs a connection slow enough for the tick to be still on its way. Offline it does not happen, because the page is then read from the replica, which has the tick.

## Cause

With no session for the page, `dispatchUnmounted` (`web/src/outline/undoManager.ts`) reads the page from the server and stamps the undo's base hash from that read. A change made from a list or a query table to a page with no session is kept only in `unresolvedWrites` (`outlineSessions.ts`), and nothing there makes the undo wait or puts the change on the read.

## Checklist

- [ ] Reproduce with a held tick, an undo and a page with no session
- [ ] The undo is planned against a tree that holds this tab's waiting writes to the page, or waits for them
- [ ] docs/architecture/frontend-editor.md, the rule on what a history replay reads when no session exists
