---
# pkm-fujh
title: Cmd-Z with the focus on a todo list undoes an edit on another page
status: completed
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

## Summary of Changes

- A change made from a list (tick, date, added todo) is an entry of the tab's one undo history, beside the outline's edits. Cmd-Z undoes whatever was done last, and Shift-Cmd-Z makes it again.
- The notice's Undo undoes the same entry, so nothing is undone twice.
- With no list on the screen, the undo goes to the Todos page and says there what it undid.
- Cmd-Z works from the Todos page's add line while it is empty.
- Also fixed: a note edit made before a tick held the text from before the tick, so undoing it unticked the todo; and two undos that failed one after the other came back in the wrong order.

- A replay reads this device's copy while the tab's own writes to the page are on their way, so two quick undos no longer file a false `[[conflict]]`.
- A refused change or add is told of on the next list when its own is gone.

The rule is in docs/architecture/frontend-editor.md, "The undo history", and its contract.

- [x] Cmd-Z in a todo list undoes the list's own last change
- [x] docs/architecture and docs/keyboard.md
- [x] property suite `todos/history.prop.ts`
