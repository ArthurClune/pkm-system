// pattern: Imperative Shell
// The chrome shared by every anchored popover: a labelled dialog beside its
// anchor, measured after layout, clamped into what can be seen of the window
// (popoverPosition.ts, visibleArea.ts), going with the anchor as the page
// scrolls and dismissed by Escape or an outside mousedown (useDismiss.ts). It
// traps no focus and takes none on open; one that is also for the keyboard
// moves focus in and back itself (PopoverButton.tsx).
import { useCallback, useEffect, useLayoutEffect, useRef,
         useState } from "react";
import { createPortal } from "react-dom";
import { isEditableTarget } from "./editableTarget";
import { placeUnderAnchor } from "./popoverPosition";
import { useDismiss } from "./useDismiss";
import { visibleArea, windowIsCut } from "./visibleArea";

/** Distance kept between the popover and every viewport edge. */
const VIEWPORT_MARGIN = 12;
/** Between the anchor and the popover. */
const GAP = 4;

/** Limits its height in styles.css. */
const ROOM = "--popover-room";

/** What a popover may be placed in. */
function placingArea() {
  return windowIsCut() ? visibleArea()
    : { left: 0, top: 0, width: window.innerWidth, bottom: window.innerHeight };
}

/** Scrolls `box`, and nothing around it, until the focused element in it
 * shows. */
function showFocused(box: HTMLElement) {
  const focused = document.activeElement;
  if (focused === box || !box.contains(focused)) return;
  const field = focused!.getBoundingClientRect();
  const { top, bottom } = box.getBoundingClientRect();
  if (field.bottom > bottom) box.scrollTop += field.bottom - bottom;
  else if (field.top < top) box.scrollTop -= top - field.top;
}

/** Whether a text field in `box` has the focus and is out of sight. Above
 * and below, any part of it counts. Sideways only the whole of it does: a
 * pinch zoom can show less than its width, and it would never be in sight. */
function fieldIsHidden(box: HTMLElement): boolean {
  const field = document.activeElement;
  if (!isEditableTarget(field) || !box.contains(field)) return false;
  const { left, right, top, bottom } = field!.getBoundingClientRect();
  const seen = visibleArea();
  return top < seen.top || bottom > seen.bottom
    || right <= seen.left || left >= seen.left + seen.width;
}

export function Popover(
  { label, anchor, onClose, remeasure, children }: {
  /** The dialog's accessible name. */
  label: string;
  /** What it opens beside and then follows: under it, or above it where only
   * that fits. */
  anchor: Element;
  onClose: () => void;
  /** The one thing callers differ on: which of their values, when they
   * change, resize the content and so invalidate the clamp — a loading
   * placeholder swapping for rows, an error line appearing. Re-renders the
   * caller does not declare here are deliberately NOT re-measured, so a
   * popover cannot drift under the pointer for cosmetic reasons. A scroll, an
   * on-screen keyboard or a pinch zoom also places it again.
   *
   * Pass a fixed-length array: it is spread into the effect's dependency
   * list, so its length must not vary between renders of one popover. */
  remeasure: readonly unknown[];
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [views, setViews] = useState(0);

  // Every resize, but of the pans only one that hides the field being typed
  // in: any other would drag the popover along. A render, not a measurement
  // here, so that the keyboard bar has moved by the time it is measured.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const placeAgain = () => setViews((n) => n + 1);
    const onPan = () => {
      if (ref.current && windowIsCut() && fieldIsHidden(ref.current)) {
        placeAgain();
      }
    };
    vv.addEventListener("resize", placeAgain);
    vv.addEventListener("scroll", onPan);
    return () => {
      vv.removeEventListener("resize", placeAgain);
      vv.removeEventListener("scroll", onPan);
    };
  }, []);

  // Kept from when the anchor was last on the page. A change made elsewhere
  // can take it off, and the popover then stays where it is.
  const anchorRect = useRef<DOMRect | null>(null);
  // Written to the element and not rendered: a render would show it a frame
  // behind its anchor on every scroll.
  const place = useCallback((el: HTMLElement) => {
    if (anchor.isConnected || anchorRect.current === null) {
      anchorRect.current = anchor.getBoundingClientRect();
    }
    const { left, top, bottom } = anchorRect.current;
    const seen = placingArea();
    const viewportHeight = seen.bottom - seen.top;
    const scrolled = el.scrollTop;
    // As the last placement left them, they would limit what is measured: a
    // fixed box is no wider than what is right of its `left`.
    el.style.left = "0";
    el.style.removeProperty(ROOM);
    const natural = el.getBoundingClientRect();
    const { width } = natural;
    const height = Math.min(natural.height,
                            viewportHeight - 2 * VIEWPORT_MARGIN);
    const placed = placeUnderAnchor({
      anchor: { left: left - seen.left, top: top - seen.top,
                bottom: bottom - seen.top },
      width, height, viewportWidth: seen.width, viewportHeight,
      margin: VIEWPORT_MARGIN, gap: GAP,
    });
    const y = placed.y + seen.top;
    el.style.left = `${placed.x + seen.left}px`;
    // Held by the edge beside the anchor: an image that loads in it changes
    // its height, and nothing places it again for that.
    const above = y + height <= top;
    el.style.top = above ? "" : `${y}px`;
    el.style.bottom = above
      ? `${document.documentElement.clientHeight - y - height}px` : "";
    const room = (above ? placed.y + height : viewportHeight - placed.y)
      - VIEWPORT_MARGIN;
    el.style.setProperty(ROOM, `${room}px`);
    if (el.scrollTop !== scrolled) el.scrollTop = scrolled;
  }, [anchor]);

  // In the capture phase, since a scroll does not bubble and a sidebar scrolls
  // by itself. A scroll of the popover's own content moves nothing.
  useEffect(() => {
    let frame: number | null = null;
    const onScroll = (e: Event) => {
      if (frame !== null
          || (e.target instanceof Node && ref.current?.contains(e.target))) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = null;
        if (ref.current) place(ref.current);
      });
    };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [place]);

  // An anchor is a wish: a badge at the right end of a long row would put a
  // 260-480px popover past the window edge, and position:fixed grows no
  // scrollbar to recover it. Measure after layout, then clamp.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    place(el);
    if (windowIsCut()) showFocused(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place, views, ...remeasure]);

  useDismiss(ref, onClose, { preventDefaultOnEscape: true });

  // Portalled to document.body, never rendered in place: the
  // clamp above is in viewport coordinates, and `position: fixed` only
  // resolves against the viewport while no ancestor imposes layout
  // containment (`content-visibility`, `contain: layout`). Inside such a
  // box this popover would paint displaced by that box's own offset --
  // 283x471px when `content-visibility: auto` was trialled on
  // `.journal-day` and rejected on the numbers. The invariant, not the one
  // rule, is what matters: see "Containment" under
  // "Layout invariants" in docs/architecture/styling.md.
  // Dismissal is unaffected: useDismiss's `contains` check is against this
  // element itself, and React still propagates synthetic events from here
  // through the REACT tree to whatever rendered the popover (the hazard
  // PdfViewer.tsx documents), so callers keep their own containment.
  return createPortal(
    <div className="block-ref-popover" role="dialog" aria-label={label}
         ref={ref}>
      {children}
    </div>,
    document.body,
  );
}
