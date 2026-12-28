---
# pkm-1etf
title: A notice's Undo, then Cmd-Z, can tick the todo again
status: completed
type: bug
priority: normal
created_at: 2026-12-24T10:19:23Z
updated_at: 2026-12-28T03:43:38Z
parent: pkm-1aqj
---

Tick a todo in a list, edit the same block in its note, press Undo on the tick's notice, then Cmd-Z. The todo is ticked again.

The note edit's recorded inverse is the whole text from before that edit, which held the tick. The notice's Undo is the one way to undo a change out of order, so only it can do this. An older case of the same thing: any other write to the block between an edit and its undo is put back too.

A fix would have the outline's undo of a text edit work on the text the block has by then, as a list's change does.


## Checklist

- [x] Undo and redo of a text edit are made on the text the block has by then
- [x] Nothing changed since: the exact earlier text and caret
- [x] The page cannot be read: the server keeps a copy of a text it would overwrite
- [x] The same words were changed again since: the later text stays, and the user is told

## Summary of Changes

**Symptom.** Tick a todo in a list, edit it in its note, press Undo on the tick's notice, then Cmd-Z: the todo is ticked again. Any other write to the block between an edit and its undo was taken back the same way, another device's too, with no copy.

**Cause.** The recorded inverse of a text edit was the block's whole text from before it, and a replay hashed it on the live text, so the server saw no conflict.

**Fix.** An entry also records the text each edit was made on, and a replay makes the same edit on the text the block has by then (`web/src/outline/carryEdit.ts`), by whole words. Rule: docs/architecture/frontend-editor.md, The undo history; cases in contracts/frontend-editor.md under the same name. Checked by `web/src/props/outline/undo.prop.ts` and `draft.prop.ts` with teeth, `web/src/outline/carryEdit.props.test.ts`, and `web/e2e/undo-text.spec.ts`.

**Decided.** When the words an edit changed were changed again since, the later text stays, for undo and redo alike. The notice says "Nothing to undo: it has changed since." No part of such a step is made, and it leaves the history, so the next Cmd-Z takes the edit before it. The same goes where a repeated word leaves it in doubt which one was changed. Before, "buy milk" made "buy oat milk", then made "buy goat milk" elsewhere, went back to "buy milk" on Cmd-Z and the later text was lost with no copy.

**Also.** The outline's notice of a refusal was at the top of the page, out of sight of a block far down it. It is now sticky (docs/architecture/styling.md, Layout invariants).

**Left.** An undo or redo that deletes a block took another device's later edit with it. pkm-tj7s fixed that on the same branch.


**Words run together.** Undoing "buy mil" to "buy milk " after another device
had made it "buy milk today" gave "buy miltoday". A step that would join two
words that both texts had apart is now refused like one whose words were
changed again.


**A redo that lost words.** "buy" made "buy milk" here, then "buy milk today" on another device: Cmd-Z gave "buy today", and Shift-Cmd-Z then said "Nothing to redo: it has changed since." and dropped the step, so "milk" was gone. The redo was made from what the edit had changed, which cannot say which of two words put in at one place comes first. Each replay now records in its entry what it found and what it left (`replayedEntry`), and the next one is made from that, for texts, blocks and a list's change alike. A replay that the server refused is not reversed by the next press. A list's redo no longer changes a todo that its undo had left alone.

**Its notice.** It stayed until the next edit in the same outline, could turn up on another page after an undo that had worked, and lay over the caret's line. It now goes with the next change, or with a press more than a second later, and `useRoomForNotice` keeps the caret's line clear of it.

**An upload's undo that was refused** took everything off redo. What it took goes back.


**A paste that could not be redone.** Paste two lines at the end of a line;
another device deletes the second and adds a word to the first. Cmd-Z worked,
and Shift-Cmd-Z said "Nothing to redo: it has changed since." and dropped the
step, so the pasted words were gone. `replayedEntry` left the whole entry as
recorded when the page lacked one of its blocks. It now records the texts of
the blocks that are there.

**An undo and its redo that were both refused** left a step that Cmd-Z did
nothing to. Each refusal turned over only what its own replay had done. A
refused replay now counts for nothing, so the change is as the one before it
left it. Rules for both: docs/architecture/frontend-editor.md, The undo
history, and its contract.


**A word put in twice.** The server refused a step that had edited one text
twice, and Cmd-Z then made each edit back on a text that had neither: "one two
two" became "one two two two". A text that already reads as the step would
leave it now stays (`resolveAnchors`).


**A Cmd-Z that did nothing and said nothing.** An earlier undo had put a word
back in front of one that the next undo was to take out. That one was then
taken for gone from its old place, and stayed. `carryEdit` now holds a word that
both changes took out, and one put in elsewhere, to be in doubt, so the user is
told.


**Correction to the record.** The message of ce7ab3ea says that all six
corrected rules of the undo model came from the contract. Three did. The other
three had no row, and their rows were written in that commit and accepted in
review: a word goes back beside one it was beside when their order changed; what
another device deleted itself is owed no copy; what this tab cut, and the server
refused to have put back, is owed no copy. The last two hold for the redo of a
delete only, and the model now says so too.
