---
# pkm-fe8s
title: Two quick undos of todos can bring back a user who left the list
status: scrapped
type: bug
priority: low
created_at: 2026-12-24T10:29:52Z
updated_at: 2026-12-26T19:50:03Z
parent: pkm-1aqj
---

Press Cmd-Z twice in a list of todos, where the first undo has to read its block, and leave the list during that read. The second undo then goes to the Todos page.

Whether a list is on the screen is looked up when a replay starts (`go` in `useTodoWrites.ts`), and the second starts only once the first is over. It should be looked up at the key press, which `ListEntry.replay` does not know of.


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: nothing is lost. The reader is only taken back to the Todos page, and only when the first undo is still reading its block.
