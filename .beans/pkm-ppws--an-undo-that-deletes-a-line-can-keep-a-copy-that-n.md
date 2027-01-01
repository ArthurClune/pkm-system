---
# pkm-ppws
title: An undo that deletes a line can keep a copy that nobody needs
status: scrapped
type: bug
priority: low
created_at: 2026-12-28T00:12:29Z
updated_at: 2027-01-01T10:24:51Z
---

An undo or redo that deletes a block has the server keep a copy when another
client has written in any block that goes, by the server's own record
(docs/architecture/write-path.md, Block authors). In the case below it keeps a
copy, on today's daily note, though nobody else wrote anything. Nothing is lost.
It needs a line made since the page was last loaded, and then undone away.

| Case | Copy |
|---|---|
| `((ref))` in the line, and the page of that block deleted. The server copies the block's text into the line | "see far words now" |

The text copied in can be another device's, and its own block is gone, so the
line counts as shared from then on. A line whose words were all this client's
gets a copy too.

## Closed by the server's record

Checked one by one on 2026-12-28, once the tab's own record (`ownText.ts`) was
gone:

| Case | Now | Checked by |
|---|---|---|
| A file in the line is deleted from the Files page | no copy | `test_an_asset_delete_leaves_the_record` |
| `[label]([[Page]])` in the line, and Page deleted | no copy | run at the server |
| `##[[Page]]`, the same | no copy | run at the server |
| Another device moves a child of the line to another page, and this tab then deletes the line and undoes the making of the child | no copy | the undo property, its exemption gone |
| A line's delete is undone, an earlier text is put back in it, and the delete is redone, where another device had written in the line | no copy | the same |
| This tab's own write to a block on another page is refused | no copy | the same |

## Checklist

- [x] Decide between the hash per block and following each case here: neither,
      the server records who wrote what
- [x] The cases chosen have a test each
- [ ] Decide whether the case that is left is worth closing: the server would have
      to take the record of the block whose text it copies in

## Reasons for Scrapping

Accepted. Nothing is lost: one copy too many, after an undo of a line that took in a deleted block's text. The rule is that a copy too many loses nothing (docs/architecture/write-path.md, Block authors).

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
