---
# pkm-tj7s
title: Undoing a new block or a split deletes what another device wrote in it, with no copy
status: todo
type: bug
priority: normal
created_at: 2026-12-27T17:03:52Z
updated_at: 2026-12-27T19:09:22Z
parent: pkm-1aqj
---

Undo and redo can delete a block. They delete it as it is by then, so what another device wrote in it since goes too. No copy is put on the daily note and no notice is shown.

## What someone sees

Each was tried in a browser against the server, with the other device's edit already on screen:

| Steps | After | Lost |
|---|---|---|
| Press Enter to make a new block. Another device writes a line in it. Cmd-Z | the new block is gone | the whole line |
| Split "one two" after "one". Another device makes the second block "two and more". Cmd-Z | one block, "one two" | "and more" |
| Join two blocks with Backspace, then Cmd-Z. Another device writes in the second. Cmd-Shift-Z | the blocks are joined as they first were | what it wrote |
| Delete selected blocks, then Cmd-Z. Another device writes in one. Cmd-Shift-Z | the blocks are deleted | what it wrote |

An undo whose words were changed again since leaves the history, so the next Cmd-Z takes the edit before it. Pressing Cmd-Z again there can reach the first two cases.

## Cause

A replay's delete carries a `base_subtree_hash` of the block as this device has it at that moment, which holds the other device's edit. The server finds no conflict, so it keeps no copy. A text edit is judged on the text it left (`carryEdit`), and a delete is not.

## Fix, to be decided

Either the undo is not made and says "Nothing to undo: it has changed since.",
as for a text edit, or the server keeps a copy.

For the copy: record in the history entry the subtree hash of the block as the
edit left it, and send that as the delete's `base_subtree_hash`. A delete
hashed on the older text was tried against the server: it still deletes, and
puts the words on the daily note. The same goes for the redo of a delete. The
cost is a copy of the user's own text when a query table's cell changed the
block meanwhile.

It is older than the work on undoing a text edit: `main` did the same before
that.

- [ ] Decide which
- [ ] A test for each of the four rows, seen to fail
- [ ] The undo property covers blocks that a replay deletes, with a mutant
