// pattern: Imperative Shell
// Puts a popup of the block editor beside the block being edited, in what can
// be seen of the window: the completion list and the date picker. Both sit in
// `.block-input-wrap`, so a scroll carries them with the block.
import { caretLineBox } from "./outline/caretDisplayLine";
import { placeUnderAnchor, roomBesideAnchor } from "./popoverPosition";
import { visibleArea } from "./visibleArea";

/** Distance kept between the popup and the edges of what is visible. */
const VIEWPORT_MARGIN = 12;
/** What a scroll to the picker leaves above it: the line it is for. */
const LINE_ROOM = 40;
/** Px of a list that are worth having beside the block: about four rows. */
const LEAST_LIST = 120;

export interface Placed {
  /** Beside the caret's line, over other lines of its block. */
  byLine: boolean;
  side: "under" | "above" | "neither";
}

/** Under the block, or above it when only that fits. Beside the caret's line
 * instead when neither side of the block has room for `least` px of `el`: a
 * long block can fill all that is visible. */
function place(
  el: HTMLElement, input: HTMLTextAreaElement,
  { least, shorten, was }: { least: number; shorten: boolean;
                             was: Placed | null },
): Placed {
  const seen = visibleArea();
  const block = el.parentElement!.getBoundingClientRect();
  const viewOf = ({ top, bottom }: { top: number; bottom: number }) => ({
    anchor: { left: block.left - seen.left, top: top - seen.top,
              bottom: bottom - seen.top },
    viewportHeight: seen.bottom - seen.top, margin: VIEWPORT_MARGIN,
  });
  const scrolled = el.scrollTop;
  // As the last placement left them, they would limit what is measured.
  el.style.maxHeight = "";
  el.style.left = "0";
  let { width, height } = el.getBoundingClientRect();
  const line = was?.byLine
    || roomBesideAnchor(viewOf(block)) < Math.min(height, least)
    ? caretLineBox(input, input.selectionEnd) : null;
  const inputTop = input.getBoundingClientRect().top;
  const anchor = line === null ? block
    : { top: inputTop + line.top, bottom: inputTop + line.bottom };
  const view = viewOf(anchor);
  const room = roomBesideAnchor(view);
  if (shorten && height > room) {
    el.style.maxHeight = `${room}px`;
    ({ width, height } = el.getBoundingClientRect());
  }
  // Unlimited, it may have had less to scroll.
  if (el.scrollTop !== scrolled) el.scrollTop = scrolled;
  const pos = placeUnderAnchor({
    ...view, width, height, viewportWidth: seen.width, gap: 0,
    stayAbove: was?.side === "above",
  });
  const y = pos.y + seen.top;
  const side = y + height <= anchor.top ? "above"
    : y < anchor.bottom ? "neither" : "under";
  el.style.left = `${pos.x + seen.left - block.left}px`;
  // Where neither side fits it stays under, so that it never covers the line.
  const top = side === "above" ? y : anchor.bottom;
  el.style.top = anchor === block && side !== "above" ? ""
    : `${top - block.top}px`;
  return { byLine: line !== null, side };
}

/** The completion list, on every render: filtering changes its height and
 * typing can wrap the line. It is shortened where neither side has room, and
 * keeps the anchor and the side it `was` on, or it would jump as it is
 * filtered. */
export function placeList(
  el: HTMLElement, input: HTMLTextAreaElement, was: Placed | null,
): Placed {
  return place(el, input, { least: LEAST_LIST, shorten: true, was });
}

/** The date picker, once, as it opens. It cannot be shortened as a list can,
 * so where neither side has room it is scrolled to. */
export function placePicker(
  el: HTMLElement, input: HTMLTextAreaElement,
): void {
  const { side } = place(el, input,
                         { least: Infinity, shorten: false, was: null });
  if (side !== "neither" || !("scrollIntoView" in el)) return;
  const seen = visibleArea();
  el.style.scrollMarginTop = `${seen.top + LINE_ROOM}px`;
  el.style.scrollMarginBottom =
    `${document.documentElement.clientHeight - seen.bottom + VIEWPORT_MARGIN}px`;
  el.scrollIntoView({ block: "nearest" });
}
