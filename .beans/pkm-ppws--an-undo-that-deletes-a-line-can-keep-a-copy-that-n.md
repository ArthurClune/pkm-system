---
# pkm-ppws
title: An undo that deletes a line can keep a copy that nobody needs
status: todo
type: bug
priority: low
created_at: 2026-12-28T00:12:29Z
updated_at: 2026-12-28T00:12:29Z
---

An undo or redo that deletes a block has the server keep a copy when the block holds anything that is not this tab's own (`ownText.ts`). In the cases below it keeps a copy, on today's daily note, though nobody else wrote anything. Nothing is lost. Each needs a line made since the page was last loaded, and then undone away.

| Case | Copy | Found by |
|---|---|---|
| A file in the line is deleted from the Files page | "list here" | review, unit run |
| `((ref))` in the line, and the page of that block deleted | "see far words now" | review, unit run |
| `[label]([[Page]])` in the line, and Page deleted in this tab. The server keeps only the label (`_unlink_bracket` in `pkm/unlink.py`), and `retitled` keeps the form of the link | "see x now" | review, unit run |
| `##[[Page]]`, the same | the line | review, one of 25 mismatches read |
| Another device moves a child of the line to another page, and this tab then deletes the line and undoes the making of the child | the child | the undo property |
| A line's delete is undone, an earlier text is put back in it by a cell notice's Undo or by undoing an edit, and the delete is redone, where another device had written or cut words in the line | the line | the undo property |
| This tab's own write to a block on another page is refused | the line | the undo property |

The label form needs what `_alias_label` and `_unlink_bracket` do, tags in the label included. It is not a one-line change to `retitled`.

A hash per block in the delete, with the server following its own `block_rewrites` from that hash, would settle the first four and remove `retitled`. That is for the sync design review (pkm-xqld).

## Checklist

- [ ] Decide between the hash per block and following each case here
- [ ] The cases chosen have a test each
- [ ] The row "An own text that the server rewrote for another reason" in contracts/frontend-editor.md says what is left
