// pattern: Imperative Shell
// The notice that stays in view lies over the page, so whatever brings a
// block or the caret into view must leave its strip free.
import { useEffect, type RefObject } from "react";
import { caretLineBox } from "../outline/caretDisplayLine";

/** Under the notice. */
const GAP = 4;

/** What makes room for each notice that is up: the days of the Journal scroll
 * together, and one can have a notice when another's goes. */
const rooms = new Set<() => void>();

/** Scrolls no further than it takes to have the caret's line in sight. */
function showCaretLine(el: HTMLTextAreaElement) {
  const line = caretLineBox(el, el.selectionEnd);
  if (line === null || !("scrollIntoView" in el)) return;
  el.style.scrollMarginTop = `${-line.top}px`;
  el.style.scrollMarginBottom = `${line.bottom - el.offsetHeight}px`;
  el.scrollIntoView({ block: "nearest" });
  el.style.scrollMarginTop = el.style.scrollMarginBottom = "";
}

/** For while `text` is told in the `edit-notice` of `outline`; null when none
 * is. The browser scrolls to each line that the caret moves to, and goes by
 * the scroll padding. */
export function useRoomForNotice(
  outline: RefObject<HTMLElement | null>, text: string | null,
): void {
  // After the effects that open an editor and place its caret.
  useEffect(() => {
    const notice = outline.current?.querySelector<HTMLElement>(".edit-notice");
    if (text === null || !notice) return;
    const { style } = notice.closest<HTMLElement>(".sidebar")
      ?? document.documentElement;
    const makeRoom = () => {
      const top = parseFloat(getComputedStyle(notice).top) || 0;
      style.scrollPaddingTop = `${top + notice.offsetHeight + GAP}px`;
    };
    makeRoom();
    rooms.add(makeRoom);
    window.addEventListener("resize", makeRoom);
    const input = outline.current?.querySelector<HTMLTextAreaElement>(
      "textarea.block-input");
    if (input) showCaretLine(input);
    return () => {
      window.removeEventListener("resize", makeRoom);
      rooms.delete(makeRoom);
      style.scrollPaddingTop = "";
      rooms.forEach((again) => again());
    };
  }, [outline, text]);
}
