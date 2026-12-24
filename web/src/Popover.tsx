// pattern: Imperative Shell
// The chrome shared by every anchored popover: a labelled dialog
// at a fixed position, measured after layout and clamped into what can be
// seen of the window (popoverPosition.ts, visibleArea.ts), dismissed by
// Escape or an outside mousedown (useDismiss.ts). It traps no focus and
// takes none on open; one that is also for the keyboard moves focus in and
// back itself (PopoverButton.tsx).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { clampPopoverPosition, placeUnderAnchor } from "./popoverPosition";
import { useDismiss } from "./useDismiss";
import { visibleArea, windowIsCut } from "./visibleArea";

/** Distance kept between the popover and every viewport edge. */
const VIEWPORT_MARGIN = 12;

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

export function Popover(
  { label, x, y, above, onClose, remeasure, children }: {
  /** The dialog's accessible name. */
  label: string;
  x: number;
  y: number;
  /** Where its bottom goes instead when it does not fit under `y`. Without
   * this it is clamped, and near the window's foot covers its anchor. */
  above?: number;
  onClose: () => void;
  /** The one thing callers differ on: which of their values, when they
   * change, resize the content and so invalidate the clamp — a loading
   * placeholder swapping for rows, an error line appearing. Re-renders the
   * caller does not declare here are deliberately NOT re-measured, so a
   * popover cannot drift under the pointer for cosmetic reasons. Only an
   * on-screen keyboard or a pinch zoom also places it again.
   *
   * Pass a fixed-length array: it is spread into the effect's dependency
   * list, so its length must not vary between renders of one popover. */
  remeasure: readonly unknown[];
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ x, y });
  const wasCut = useRef(false);
  const [resizes, setResizes] = useState(0);

  // A resize of the visual viewport, never its scroll: a pan would drag the
  // popover along. A render, not a measurement here, so that the keyboard
  // bar has moved by the time it is measured.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => {
      if (wasCut.current || windowIsCut()) setResizes((n) => n + 1);
    };
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, []);

  // An anchor is a wish: a badge at the right end of a long row would put a
  // 260-480px popover past the window edge, and position:fixed grows no
  // scrollbar to recover it. Measure after layout, then clamp.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const cut = windowIsCut();
    wasCut.current = cut;
    const seen = cut ? visibleArea()
      : { left: 0, top: 0, width: window.innerWidth,
          bottom: window.innerHeight };
    const seenHeight = seen.bottom - seen.top;
    el.style.maxHeight = "";
    let { width, height } = el.getBoundingClientRect();
    const room = seenHeight - 2 * VIEWPORT_MARGIN;
    if (cut && height > room) {
      el.style.maxHeight = `${room}px`;
      ({ width, height } = el.getBoundingClientRect());
    }
    if (cut) showFocused(el);
    const sizes = {
      width, height, viewportWidth: seen.width, viewportHeight: seenHeight,
      margin: VIEWPORT_MARGIN,
    };
    const left = x - seen.left;
    const placed = above === undefined
      ? clampPopoverPosition({ x: left, y: y - seen.top, ...sizes })
      : placeUnderAnchor({
        anchor: { left, top: above - seen.top, bottom: y - seen.top },
        gap: 0, ...sizes,
      });
    setPos({ x: placed.x + seen.left, y: placed.y + seen.top });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [x, y, above, resizes, ...remeasure]);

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
         ref={ref} style={{ left: pos.x, top: pos.y }}>
      {children}
    </div>,
    document.body,
  );
}
