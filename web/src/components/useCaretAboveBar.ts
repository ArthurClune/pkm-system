// pattern: Imperative Shell
// Scrolls the line being typed clear of the phone's keyboard bar. The browser
// scrolls only until the caret is in the window, and does not know that the
// bar covers its foot. `scroll-padding-bottom` would tell desktop engines, but
// iOS Safari ignores it here: the app around the page does its scrolling.
import { useEffect, type RefObject } from "react";
import { caretLineBox } from "../outline/caretDisplayLine";
import { visibleArea } from "../visibleArea";

/** Between the line and the bar. */
const GAP = 4;

/** Runs when a value in `when` changes, and never on a scroll, or the reader
 * could not scroll away from the line. `when` has a fixed length. */
export function useCaretAboveBar(
  ref: RefObject<HTMLTextAreaElement | null>, enabled: boolean,
  when: readonly unknown[],
): void {
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el || !("scrollIntoView" in el)) return;
    const line = caretLineBox(el, el.selectionEnd);
    if (line === null) return;
    const box = el.getBoundingClientRect();
    const { bottom: foot } = visibleArea();
    if (box.top + line.bottom + GAP <= foot) return;
    // Margins that make the line and the covered strip the scrolled-to box, so
    // that whatever scrolls around the block, a sidebar too, does it.
    const covered = document.documentElement.clientHeight - foot + GAP;
    el.style.scrollMarginTop = `${-line.top}px`;
    el.style.scrollMarginBottom = `${covered - (box.height - line.bottom)}px`;
    el.scrollIntoView({ block: "nearest" });
    el.style.scrollMarginTop = el.style.scrollMarginBottom = "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...when]);
}
