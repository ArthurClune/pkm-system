// pattern: Imperative Shell
// How far the assistant panel rises to stay above an on-screen keyboard, or an
// iPad's floating keyboard bar. iOS would scroll the page instead, which does
// not move a fixed panel, so the panel's box takes the focus without a scroll.
import { useCallback, useEffect, useState, type RefObject } from "react";
import { readKeyboardInset } from "../visibleArea";

/** `box` is the field typed in: a keyboard that is up for another one does not
 * move the panel. `onFocus` is for the box, as its keyboard may be up
 * already. */
export function useKeyboardLift(box: RefObject<HTMLElement | null>): {
  lift: number; onFocus: () => void;
} {
  const [lift, setLift] = useState(0);
  const measure = useCallback(() => {
    const typing = box.current !== null
      && document.activeElement === box.current;
    // a pinch zoom also leaves the window's foot out of view
    const zoomed = (window.visualViewport?.scale ?? 1) > 1.01;
    setLift(typing && !zoomed ? Math.round(readKeyboardInset()) : 0);
  }, [box]);
  // Nothing on blur: a press on Send blurs the box, and the button must not
  // move from under it. The keyboard's going is a resize.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    vv.addEventListener("resize", measure);
    vv.addEventListener("scroll", measure);
    return () => {
      vv.removeEventListener("resize", measure);
      vv.removeEventListener("scroll", measure);
    };
  }, [measure]);
  return { lift, onFocus: measure };
}
