---
# pkm-p8pq
title: After an undo the server refused, the next undo takes the edit before it
status: scrapped
type: bug
priority: low
created_at: 2026-12-28T00:39:08Z
updated_at: 2027-01-01T10:24:51Z
parent: pkm-1aqj
---

Observed: three edits make a line "one two three". The server refuses the undo
of the last one, so the line stays. Cmd-Z again takes back the edit before it
and gives "one three". Two redos bring everything back, so no words are lost.
To try the refused undo again the user has to press redo, which does nothing,
and then undo, and nothing says so.

Cause: an entry changes stacks at the keypress and stays on redo when the
server refuses its undo (docs/architecture/frontend-editor.md, The undo
history). The next undo takes the one before it.

- [ ] A refused undo goes back on the undo stack when nothing was pressed or
      changed since, and a refused redo on the redo stack
- [ ] The row in docs/architecture/contracts/frontend-editor.md, the undo model
      (web/src/props/outline/undoRun.ts) and a mutant go with it

## Reasons for Scrapping

Accepted. No words are lost, and redo brings everything back. It takes an undo that the server refuses.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
