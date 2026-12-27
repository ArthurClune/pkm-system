---
# pkm-67iv
title: Arrowing down the / menu does not scroll it, so the selected row goes out of sight
status: completed
type: bug
priority: normal
created_at: 2026-12-26T20:51:33Z
updated_at: 2026-12-26T23:01:17Z
---

## Symptom

Type `/` and press the down arrow past about the tenth row. The menu does not scroll, so the selected row is below its edge and Enter picks something you cannot see. Measured at 1100 x 760: the row at 843 to 872, the menu ending at 740, its scrollTop 0. The `[[` and `#` lists are the same popup.

## Cause

`.ac-popup` scrolls (it has a max-height), but nothing scrolls the selected row into it: `AutocompletePopup` only sets a class and `aria-selected` on the row.

## Checklist

- [x] The selected row is always in sight, when arrowing down and up (the selection stops at each end), as `LocalFilePicker` already does it
- [x] Only the list scrolls, never the page
- [x] A mouse resting on the list does not take the selection as it scrolls
- [x] A browser test beside the menu's placement spec

The table cell editor's suggestion list (`CellTextarea`) uses the same class and also only marks its row; check whether it has the same fault.

## Summary of Changes

Symptom: arrowing down the /, [[ or # menu moved the selection below the menu's
edge, and Enter picked a row that could not be seen. Both lists of a table
cell's editor (the column's values, and page titles after [[ or #) had the same
fault.

Cause: nothing scrolled the list to its selected row.

`useSelectedRowInSight` now does, for the block editor and the table cell. It
runs after the placement, which can shorten the list, and sets the list's own
scrollTop, because scrollIntoView also scrolls the page when the list is partly
out of the window. It acts only when the selection, the rows or the list's
height change, so other renders leave a list the reader has scrolled where it
is. A mouse over the list never took the selection, and a test now holds that.

Rule: docs/architecture/frontend-editor.md, "Popups beside the block". Specs:
web/e2e/popup-selected-row.spec.ts.
