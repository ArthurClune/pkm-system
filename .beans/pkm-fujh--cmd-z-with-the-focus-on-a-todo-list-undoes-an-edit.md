---
# pkm-fujh
title: Cmd-Z with the focus on a todo list undoes an edit on another page
status: todo
type: bug
priority: normal
created_at: 2026-12-24T01:44:30Z
updated_at: 2026-12-24T01:44:30Z
parent: pkm-1aqj
---

## Symptom

Tick a todo by mistake on the Todos page or in the due strip and press Cmd-Z with the focus still on the checkbox. The app goes to the page of the last outline edit and undoes that. The tick stays. Redo brings the edit back.

## Cause

A change made from a list is not in the outline's history. Its Undo is on the notice. `web/src/components/UndoRedoKeys.tsx` takes Cmd-Z wherever the focus is, outside a text field.

## Likely fix

While the focus is in `.todos-page` or `.due-strip`, Cmd-Z runs the Undo of the notice that is showing, and does nothing when there is none. Best done before the board and the week view add more such places.

- [ ] Cmd-Z in a todo list undoes the list's own last change or nothing
- [ ] docs/architecture/frontend.md, "Changes made from a list", and docs/keyboard.md
