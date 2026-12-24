---
# pkm-1etf
title: A notice's Undo, then Cmd-Z, can tick the todo again
status: todo
type: bug
created_at: 2026-12-24T10:19:23Z
updated_at: 2026-12-24T10:19:23Z
parent: pkm-1aqj
---

Tick a todo in a list, edit the same block in its note, press Undo on the tick's notice, then Cmd-Z. The todo is ticked again.

The note edit's recorded inverse is the whole text from before that edit, which held the tick. The notice's Undo is the one way to undo a change out of order, so only it can do this. An older case of the same thing: any other write to the block between an edit and its undo is put back too.

A fix would have the outline's undo of a text edit work on the text the block has by then, as a list's change does.
