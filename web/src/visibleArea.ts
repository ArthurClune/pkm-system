// pattern: Imperative Shell
// Which part of the window the reader can see, for placing what floats over
// the page. In getBoundingClientRect's coordinates, which `position: fixed`
// shares.
import { keyboardInset } from "./outline/keyboardBar";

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

/** How much of the window's foot an on-screen keyboard covers. 0 where there
 * is no visualViewport (jsdom). */
export function readKeyboardInset(): number {
  const vv = window.visualViewport;
  return vv ? keyboardInset(document.documentElement.clientHeight,
                            vv.height, vv.offsetTop) : 0;
}

/** Whether a keyboard or a pinch zoom hides part of the window. The client
 * sizes are whole pixels and the visual viewport's are not. */
export function windowIsCut(): boolean {
  const { clientWidth, clientHeight } = document.documentElement;
  const vv = window.visualViewport;
  return !!vv
    && (vv.width < clientWidth - 1 || vv.height < clientHeight - 1);
}
