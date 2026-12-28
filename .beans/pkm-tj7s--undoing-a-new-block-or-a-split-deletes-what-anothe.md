---
# pkm-tj7s
title: Undoing a new block or a split deletes what another device wrote in it, with no copy
status: completed
type: bug
priority: normal
created_at: 2026-12-27T17:03:52Z
updated_at: 2026-12-28T00:12:48Z
parent: pkm-1aqj
---

Undo and redo can delete a block. They deleted it as it was by then, so what another device wrote in it since went too. No copy was put on the daily note and no notice was shown.

## What someone saw

| Steps | After | Lost |
|---|---|---|
| Press Enter to make a new block. Another device writes a line in it. Cmd-Z | the new block is gone | the whole line |
| Type "buy oat milk" in a new block. Another device makes it "buy goat milk". Cmd-Z is refused ("Nothing to undo: it has changed since."). Cmd-Z again | the new block is gone | "buy goat milk" |
| Split "one two" after "one". Another device makes the second block "two and more". Cmd-Z | one block, "one two" | "and more" |
| Join two blocks with Backspace, then Cmd-Z. Another device writes in the second. Cmd-Shift-Z | the blocks are joined as they first were | what it wrote |
| Delete selected blocks, then Cmd-Z. Another device writes in one. Cmd-Shift-Z | the blocks are deleted | what it wrote |

## Cause

A replay's delete carried a `base_subtree_hash` of the block as this device had it at that moment, which held the other device's edit. The server found no conflict, so it kept no copy.

## Decision

The undo still removes the block, and another device's later words are saved as a conflict copy. Nothing changed by another device means no copy, ever.

- [x] Decide which
- [x] A test for each of the rows, seen to fail
- [x] The undo property covers blocks that a replay makes and deletes and those under them, with mutants
- [x] Browser tests, "buy goat milk" among them

## Summary of Changes

**Now.** The words land on today's daily note under `[[conflict]] [[Page]] — deleted while edited elsewhere`. The undo itself says nothing about it.

**How.** A hash of the block as the edit left it was tried first. It also copied what this tab had typed there since, or changed from a list or a query cell. So the tab records which texts of a block came only from its own writes (`outline/ownText.ts`), and a replayed delete is hashed on the block as holding those (`stampOwnDeletes`). The rule and its reason are in `docs/architecture/frontend-editor.md` § The undo history, and the cases in the contract's section of that name.

**Found by the property while this was written**, each with a unit test: two waiting undos that put one block back; a block under one that the tab knew nothing of; words of another device that an undo puts back; a line made, edited, deleted, all undone and made again.

**After review.** Two more ways to lose another device's words with no copy, and no notice:

- It moved the block to another page and wrote in it there. Cmd-Z then emptied the block. The recorded text was sent with no hash, since the page read lacked the block. It now goes with the hash of what the edit left (`resolveAnchors`).
- A query cell was set over its words, and the notice's Undo put them back. They then counted as this tab's own, and undoing the line took them. That Undo now goes through `asReplay`, and a notice's Undo has to name the batch it sends (`NoticeUndo`).

**Left.** A copy that nobody needs can still be kept (pkm-ppws), and a block joined into a new line can go with it (pkm-27ze). An edit from another tab of the same browser counts as another device's.
