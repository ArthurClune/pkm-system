// pattern: Functional Core

/** Whether a key event's target is a text field that owns its own keys:
 * an input, a textarea or contentEditable. A window or tree shortcut that
 * would act on something else leaves these alone. A checkbox holds no text
 * and no undo, and keeps the focus after a click, so it is not one. */
export function isEditableTarget(target: EventTarget | null): boolean {
  return (target instanceof HTMLInputElement && target.type !== "checkbox")
    || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLElement && target.isContentEditable);
}

/** Set by `island` on its root: a table surface, a todo's checkbox or chip. */
export const TABLE_ISLAND_ATTR = "data-table-island";

/** Whether a key event's target sits inside an `island` root (a focused
 * cell, a sort button, the filter, a todo's checkbox). The island passes
 * Cmd and Ctrl chords on for window shortcuts, so a tree shortcut must skip
 * them itself. */
export function isInTableIsland(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest(`[${TABLE_ISLAND_ATTR}]`) !== null;
}
