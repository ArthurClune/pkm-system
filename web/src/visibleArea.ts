// pattern: Imperative Shell
// Which part of the window the reader can see, for placing what floats over
// the page. In getBoundingClientRect's coordinates, which `position: fixed`
// shares.
import { useEffect, useState } from "react";

/** An on-screen keyboard shrinks only the visual viewport, and the phone's
 * keyboard bar sits on top of the keyboard. */
export function visibleArea() {
  const { clientWidth, clientHeight } = document.documentElement;
  const vv = window.visualViewport;
  const bar = document.querySelector(".keyboard-bar");
  const left = vv?.offsetLeft ?? 0;
  const top = vv?.offsetTop ?? 0;
  return {
    left, top, width: vv?.width ?? clientWidth,
    bottom: Math.min(top + (vv?.height ?? clientHeight),
      bar?.getBoundingClientRect().top ?? Infinity),
  };
}

/** Whether a keyboard or a pinch zoom hides part of the window. The client
 * sizes are whole pixels and the visual viewport's are not. */
export function windowIsCut(): boolean {
  const { clientWidth, clientHeight } = document.documentElement;
  const vv = window.visualViewport;
  return !!vv
    && (vv.width < clientWidth - 1 || vv.height < clientHeight - 1);
}

/** Counts the resizes of the visual viewport: an on-screen keyboard coming or
 * going, or a pinch zoom. Rendering on it rather than measuring in a listener
 * of one's own lets the keyboard bar move first. */
export function useVisualResizes(): number {
  const [resizes, setResizes] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => setResizes((n) => n + 1);
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, []);
  return resizes;
}
