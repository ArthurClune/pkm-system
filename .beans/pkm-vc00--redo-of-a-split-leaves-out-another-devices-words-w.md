---
# pkm-vc00
title: Redo of a split leaves out another device's words when its first line was deleted
status: todo
type: bug
priority: low
created_at: 2026-12-28T00:39:08Z
updated_at: 2026-12-28T00:39:08Z
parent: pkm-1aqj
---

Observed: a line "oat milk" is split into "oat " and "milk". Another device
adds " today" to the second and deletes the first. Undo leaves an empty page,
and redo gives "milk". "milk today" is in the copy on the daily note and not
on the page.

Cause: `replayedEntry` in web/src/outline/history.ts rewrites only the texts of
an entry when the page lacks one of its blocks, since `invertOps` gives nothing
for the whole batch then. A block that the replay took out is put back as it
was recorded, not as it was found.

- [ ] A block that a replay took out is put back as it was found, with what was
      under it, also when another block of the step is gone
- [ ] The row "The rest, when the page lacked a block that the replay changes" in
      docs/architecture/contracts/frontend-editor.md, the undo model and a mutant
      go with it
