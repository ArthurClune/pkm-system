// pattern: Imperative Shell
// Puts a popup of the block editor beside the block being edited, in what can
// be seen of the window: the completion list and the date picker. Both sit in
// `.block-input-wrap`, so a scroll carries them with the block.
import { placeUnderAnchor, roomBesideAnchor } from "./popoverPosition";
import { visibleArea } from "./visibleArea";

/** Distance kept between the popup and the edges of what is visible. */
export const VIEWPORT_MARGIN = 12;

/** Under the block, or above it when only that fits. Where neither does, a
 * list is shortened to the taller side (`shorten`); anything else stays under,
 * so that it never covers the block, and "neither" tells the caller. */
export function placeByBlock(
  el: HTMLElement, { shorten = false, stayAbove = false } = {},
): "under" | "above" | "neither" {
  const seen = visibleArea();
  const block = el.parentElement!.getBoundingClientRect();
  const view = {
    anchor: { left: block.left - seen.left, top: block.top - seen.top,
              bottom: block.bottom - seen.top },
    viewportHeight: seen.bottom - seen.top, margin: VIEWPORT_MARGIN,
  };
  const scrolled = el.scrollTop;
  // As the last placement left them, they would limit what is measured.
  el.style.maxHeight = "";
  el.style.left = "0";
  let { width, height } = el.getBoundingClientRect();
  const room = roomBesideAnchor(view);
  if (shorten && height > room) {
    el.style.maxHeight = `${room}px`;
    ({ width, height } = el.getBoundingClientRect());
  }
  // Unlimited, it may have had less to scroll.
  if (el.scrollTop !== scrolled) el.scrollTop = scrolled;
  const pos = placeUnderAnchor({
    ...view, width, height, viewportWidth: seen.width, gap: 0, stayAbove,
  });
  const top = pos.y + seen.top;
  el.style.left = `${pos.x + seen.left - block.left}px`;
  if (top + height <= block.top) {
    el.style.top = `${top - block.top}px`;
    return "above";
  }
  el.style.top = "";
  return top < block.bottom ? "neither" : "under";
}
