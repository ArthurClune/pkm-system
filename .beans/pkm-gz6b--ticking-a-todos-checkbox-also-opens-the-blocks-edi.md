---
# pkm-gz6b
title: Ticking a todo's checkbox also opens the block's editor
status: completed
type: bug
priority: normal
created_at: 2026-12-23T13:06:33Z
updated_at: 2026-12-23T14:26:44Z
---

**Symptom.** Clicking a todo's checkbox in the outline ticks it and also opens the block for editing. The rendered line and its checkbox are replaced at once by the raw text, `{{DONE}} buy milk`, with the caret at the end. On a phone or tablet that should also bring up the on-screen keyboard (not tried on a device).

**Reproduce.** On any page, write `{{TODO}} buy milk` and press Escape. Click the checkbox with the mouse. Expected: the box is ticked and the block stays rendered. Actual: a `textarea.block-input` holding `{{DONE}} buy milk` has the focus.

Unit tests do not show it: they check that the toggle is called, not that the row stays closed.

**Where.** `TodoCheckbox` (`web/src/components/TodoCheckbox.tsx`) handles only `onChange`. The click goes on to the `.block-text` wrapper in `web/src/components/EditableBlockTree.tsx`, whose `onClick` calls `handlers.onFocusBlock`. The due chip in `TodoMeta.tsx` avoids the same thing by spreading `island` (`web/src/tables/island.ts`).

`web/e2e/todo-due.spec.ts` ("a ticked todo keeps its chip and loses its colour") expects the present behaviour and changes with the fix.

- [x] A click on the checkbox ticks the todo and leaves the block rendered
- [x] A browser test pins it

## Summary of Changes

The checkbox spreads `island`, so its click no longer reaches the row. It then keeps the focus, and `isEditableTarget` counted every input as a text field, which would have swallowed Cmd-Z after a tick; a checkbox is no longer counted. The rule is in `docs/architecture/frontend-editor.md`, "The date picker".
