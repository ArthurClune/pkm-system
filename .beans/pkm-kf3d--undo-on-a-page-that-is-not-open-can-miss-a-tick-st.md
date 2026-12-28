---
# pkm-kf3d
title: Undo on a page that is not open can miss a tick still on its way, and leave a conflict copy
status: completed
type: bug
priority: low
created_at: 2026-12-24T00:40:12Z
updated_at: 2026-12-27T19:09:22Z
parent: pkm-1aqj
---

## Symptom

Edit a todo's words on its page and leave the page. Tick the todo in the Todos page or the due strip, and press Cmd-Z before the tick has reached the server. Cmd-Z undoes the last outline edit, which is the edit of the words. It is sent as an edit of the text from before the tick, so the server takes it for a conflict with the tick and saves a copy under a `[[conflict]]` header, though nobody else edited the block.

Worked out from the code, not reproduced. It needs a connection slow enough for the tick to be still on its way. Offline it does not happen, because the page is then read from the replica, which has the tick.

## Cause

With no session for the page, `dispatchUnmounted` (`web/src/outline/undoManager.ts`) reads the page from the server and stamps the undo's base hash from that read. A change made from a list or a query table to a page with no session is kept only in `unresolvedWrites` (`outlineSessions.ts`), and nothing there makes the undo wait or puts the change on the read.

## Checklist

- [x] Reproduce with a held tick, an undo and a page with no session
- [x] The undo is planned against a tree that holds this tab's waiting writes to the page, or waits for them
- [x] docs/architecture/frontend-editor.md, the rule on what a history replay reads when no session exists


## Summary of Changes

**Symptom.** In a second tab on a slow link, edit a block on its page, leave the page, change the same block in a query table and press Cmd-Z before that change has arrived. The older text lands under a `[[conflict]]` header on the daily note, though nobody else edited the block.

**What was left of the bean.** The case it describes no longer happens in a tab that has the replica: the undo then reads the page from the replica, which has the waiting write. A tick is also in the history itself now, so the first Cmd-Z undoes the tick. The bug was left in a tab with no replica, which waited two seconds for its writes and then took the server's page without them.

**Fix.** When the replica cannot answer, `readOwnWrites` puts the waiting
writes on the server's answer, as an outline session does with its own, and
leaves out one that is refused meanwhile. The lists' Undo reads the same way.

A waiting write that creates, moves or deletes a block is still waited for, up
to two seconds, since the answer does not say whether it has the write. Put on
twice, a move shifts the blocks after it twice: in a second tab, a block moved
up and then down, then two quick Cmd-Z from another view, came back one place
off. A write that was made and delivered while the page was being read makes
it be read again.

**Rule.** docs/architecture/frontend-editor.md, The undo history; the cases are in contracts/frontend-editor.md under the same name. Checked by `web/src/props/outline/undo.prop.ts`, with teeth, and `web/e2e/undo-text.spec.ts`.
