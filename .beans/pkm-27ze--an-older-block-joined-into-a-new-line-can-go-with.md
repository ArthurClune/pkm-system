---
# pkm-27ze
title: An older block joined into a new line can go with it, with no copy
status: scrapped
type: bug
priority: low
created_at: 2026-12-28T00:12:28Z
updated_at: 2027-01-01T10:24:51Z
---

An older block that is joined into a new line can be lost with that line, with no copy. The older block may hold another device's words.

Steps, from a unit run in review:

1. Make a new line "Note:: milk", above an older block " theirs or old".
2. Press Backspace at the start of the older block, so that it joins the line: "Note:: milk theirs or old".
3. Change one of the joined words with a write that history does not have: a query cell, or the Link button under unlinked references. The line is "Note:: milk theirs or OLD".
4. Press Cmd-Z three times. The first, on the join, is refused ("Nothing to undo: it has changed since.") and leaves the history. The second takes out "Note:: milk". The third deletes the line, with " theirs or OLD" in it, and no copy is kept.

**Cause.** The server records who made each block and whether another client has written in it since (docs/architecture/write-path.md, Block authors). The join is a write by this client to a block that this client made, so the line still counts as its own (`when_written` in `server/src/pkm/server/block_authors.py`). Nothing says that the words came from another block, which the join deleted.

It needs a write that history does not have, on those very words, so it is rare. In the browser a plain join undoes correctly.

## Checklist

- [ ] A line that a block was joined into counts as the client's own only if
      both blocks did. The server sees a write and a delete in one batch, not a
      join
- [ ] A split the same, for the half that goes to a new block
- [ ] The undo property joins blocks, with a mutant that is caught
- [ ] The table of events in contracts/write-path.md, Block authors, has the
      row, and shared/fixtures/block_authors.json the case

## Reasons for Scrapping

Accepted, knowing that words can be lost with no copy. It takes a block joined into a new line, a write to the joined words that history does not have (a query cell or the Link button), and three undos.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
