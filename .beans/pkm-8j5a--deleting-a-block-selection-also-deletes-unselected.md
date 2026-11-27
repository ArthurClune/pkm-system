---
# pkm-8j5a
title: Deleting a block selection also deletes unselected children below it
status: completed
type: bug
priority: normal
created_at: 2026-11-27T14:16:19Z
updated_at: 2026-11-27T15:26:46Z
---

Symptom: select rows 3,4,5 of 1 / 2 > 3 > 4 > (5, 6) and press Delete: 6 disappears too, though it was not selected.

Cause: deleteSelection in web/src/outline/edits.ts emits a delete op for each selection root only, and a delete cascades the whole subtree, so a selected block's visible children that lie below the selection go with it.

Rule: a visible unselected child of a deleted block survives. It (with its subtree) is rehomed as a child of the row visually above the selection, one indent in, so 1 / 2 / 6 in the example; with no row above, it becomes top-level. Hidden children of a selected collapsed block still go with it.

- [x] Failing unit tests in edits.test.ts
- [x] Fix deleteSelection
- [x] Update the outline property model (deleteSubtrees) and its tests
- [x] pnpm verify, proptest web
- [x] Docs check


## Summary of Changes

Symptom: select rows 3, 4, 5 of 1 / 2 > 3 > 4 > (5, 6) and press Delete or Backspace: row 6 disappears too, though it was not selected.

Cause: deleteSelection emitted a delete for each selection root only, and a delete cascades over the whole subtree.

Fix: deleteSelection first moves each unselected row on screen under a selected block (strandedRows) to strandedDestination: under the row on screen above the selection, one indent in, ahead of that row's later children; top-level with no row above; expanding a collapsed row above; beside a table above rather than inside it. Hidden children of a selected collapsed block still go with it. Focus with no row above lands on the first kept row.

- Contract rows: docs/architecture/contracts/frontend-editor.md § Rules an edit must not break; rule row in frontend-editor.md § Rules an edit must not break.
- Outline property model deleteSubtrees restated from the contract; new teeth mutant (moves dropped, so the delete takes the rows below); reach label 'deleteSel moves stranded rows' with floor 0.047 (half the lowest share, 0.0948, over 31 unseeded runs).
- e2e: edit.spec.ts covers the reported case by keypress; conflict-landing.spec.ts now selects parent and child, since selecting the parent alone no longer deletes the child.
- perf frontend: no changes against the baseline.
