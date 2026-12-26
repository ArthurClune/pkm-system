// pattern: Imperative Shell
// Keeps the selected row of a completion list where it can be seen.
import { useLayoutEffect, useRef, type RefObject } from "react";

/** Scrolls `list` only. `scrollIntoView` would also scroll the page when the
 * list is partly out of the window. */
function showSelectedRow(list: HTMLElement) {
  const row = list.querySelector('[aria-selected="true"]');
  if (row === null) {
    list.scrollTop = 0;
    return;
  }
  const { top, bottom } = row.getBoundingClientRect();
  const listTop = list.getBoundingClientRect().top + list.clientTop;
  const listBottom = listTop + list.clientHeight;
  if (top < listTop) list.scrollTop -= listTop - top;
  else if (bottom > listBottom) list.scrollTop += bottom - listBottom;
}

/** Acts when the selection, the rows or the list's height change, and on no
 * other render: the reader may have scrolled the list. Call it after whatever
 * sets the list's height, since layout effects run in order. */
export function useSelectedRowInSight(
  list: RefObject<HTMLElement | null>, selected: number,
  labels: readonly string[],
): void {
  const shown = useRef("");
  useLayoutEffect(() => {
    const el = list.current;
    const now = el ? JSON.stringify([selected, el.clientHeight, labels]) : "";
    if (el && now !== shown.current) showSelectedRow(el);
    shown.current = now;
  });
}
