---
# pkm-7qhb
title: An undo the queue refuses by throwing moves to redo
status: scrapped
type: bug
priority: normal
created_at: 2026-12-24T13:37:31Z
updated_at: 2026-12-26T19:50:03Z
---

On the Todos page, sendEdits in web/src/todos/useTodoWrites.ts reports 'sent' when the queue throws while a list change is being undone. The entry then moves to redo, but the contract (docs/architecture/contracts/frontend-editor.md) says it goes back on undo. The notice still offers Undo.

Found by reading the code. The only known cause of such a throw is a queue that has been disposed.

- [ ] A failing test: an undo whose enqueue throws stays on undo
- [ ] Fix, and cover the throw in the undo history's property suite


## Reasons for Scrapping

Arthur's ruling, 2026-12-26: the only known cause of the throw is a queue that has been disposed. Reopen if a live queue is found to throw.
