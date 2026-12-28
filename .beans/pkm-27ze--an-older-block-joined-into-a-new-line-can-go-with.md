---
# pkm-27ze
title: An older block joined into a new line can go with it, with no copy
status: todo
type: bug
priority: low
created_at: 2026-12-28T00:12:28Z
updated_at: 2026-12-28T00:12:28Z
---

An older block that is joined into a new line can be lost with that line, with no copy. The older block may hold another device's words.

Steps, from a unit run in review:

1. Make a new line "Note:: milk", above an older block " theirs or old".
2. Press Backspace at the start of the older block, so that it joins the line: "Note:: milk theirs or old".
3. Change one of the joined words with a write that history does not have: a query cell, or the Link button under unlinked references. The line is "Note:: milk theirs or OLD".
4. Press Cmd-Z three times. The first, on the join, is refused ("Nothing to undo: it has changed since.") and leaves the history. The second takes out "Note:: milk". The third deletes the line, with " theirs or OLD" in it, and no copy is kept.

**Cause.** `grow` in `web/src/outline/ownText.ts` counts the joined text as this tab's own because the text it was made on was. The words came from another block, which the join deleted.

It needs a write that history does not have, on those very words, so it is rare. In the browser a plain join undoes correctly.

## Checklist

- [ ] A join's text counts as own only if both blocks' texts were
- [ ] A split the same, for the half that goes to a new block
- [ ] The undo property joins blocks, with a mutant that is caught
- [ ] The table "Which texts of a block are this tab's own" in contracts/frontend-editor.md has the row
