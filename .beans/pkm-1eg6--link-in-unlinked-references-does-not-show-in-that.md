---
# pkm-1eg6
title: Link in unlinked references does not show in that page when it is open in the sidebar
status: completed
type: bug
priority: low
created_at: 2026-12-28T15:20:55Z
updated_at: 2026-12-28T15:20:55Z
---

## Symptom

Page A is open, with page B in the sidebar. Press Link on a line of B in A's unlinked references. The sidebar keeps the old text until the write is delivered, so for as long as the device is offline. A change from a todo list or a query cell shows at once.

Reproduced in a unit test by the sync design review. Not checked: what an edit of that line in the sidebar during the wait does to the link.

## Cause

UnlinkedSection (web/src/components/UnlinkedSection.tsx) queues the write and does not apply it to an open session of the page. The other writers from outside an outline do both, each with its own copy of the code.

## Checklist

- [x] A failing test: the open outline shows the link before the write is delivered
- [x] One helper queues a write and shows it in the open pages, used by the lists, the cells, undo, the outline and this button. After pkm-eca8, which changes the same callers
- [x] An edit of the line in the sidebar while the write waits keeps the link

## Summary of Changes

`queueAndShow` (web/src/outline/queueAndShow.ts) queues a write and shows it in the open pages. The todo lists, the query cells, undo and redo, and the Link button use it. An edit of the line in the sidebar is then made on the linked text, so it keeps the link.

The outline does not use it. It holds its own session, and has a tree of its own to change when it has none.

Not changed: Link is made on the text that the unlinked references list was read with. If the line has changed since, the link wins and the server keeps the newer text on the daily note.
