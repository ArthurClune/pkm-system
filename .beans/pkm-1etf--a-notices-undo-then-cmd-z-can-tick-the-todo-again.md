---
# pkm-1etf
title: A notice's Undo, then Cmd-Z, can tick the todo again
status: in-progress
type: bug
priority: normal
created_at: 2026-12-24T10:19:23Z
updated_at: 2026-12-27T16:21:30Z
parent: pkm-1aqj
---

Tick a todo in a list, edit the same block in its note, press Undo on the tick's notice, then Cmd-Z. The todo is ticked again.

The note edit's recorded inverse is the whole text from before that edit, which held the tick. The notice's Undo is the one way to undo a change out of order, so only it can do this. An older case of the same thing: any other write to the block between an edit and its undo is put back too.

A fix would have the outline's undo of a text edit work on the text the block has by then, as a list's change does.


## Checklist

- [x] Undo and redo of a text edit are made on the text the block has by then
- [x] Nothing changed since: the exact earlier text and caret
- [x] The page cannot be read: the server keeps a copy of a text it would overwrite
- [ ] Decide what an undo does when the same words were changed again since, then build it

## So far

**Symptom.** Tick a todo in a list, edit it in its note, press Undo on the tick's notice, then Cmd-Z: the todo is ticked again. Any other write to the block between an edit and its undo was taken back the same way, another device's too, with no copy.

**Cause.** The recorded inverse of a text edit was the block's whole text from before it, and a replay hashed it on the live text, so the server saw no conflict.

**Fix.** An entry also records the text each edit was made on, and a replay makes the same edit on the text the block has by then (`web/src/outline/carryEdit.ts`), by whole words. Rule: docs/architecture/frontend-editor.md, The undo history; cases in contracts/frontend-editor.md under the same name. Checked by `web/src/props/outline/undo.prop.ts` with teeth, and `web/e2e/undo-text.spec.ts`.

**Open.** When the same words were changed again since the edit, the recorded text still goes back whole and the later one is lost with no copy, as before. Example: "buy milk" is made "buy oat milk", another device makes it "buy goat milk", Cmd-Z gives "buy milk". Either the later text stays and the notice says there is nothing to undo, as for a list's change, or the undo wins and the later text goes to the daily note under `[[conflict]]`.
