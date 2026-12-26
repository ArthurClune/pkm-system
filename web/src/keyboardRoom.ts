// pattern: Imperative Shell
// The room added at the foot of the page and of an overlaid sidebar while a
// phone's keyboard bar is up, so that their last line can be scrolled clear of
// the bar. Taking it away shortens the page, which can scroll it.
import { onStripHold, stripIsHeld } from "./todos/useStripHold";

const ROOM = "--keyboard-room";
let bars = 0;
let stopWaiting: (() => void) | null = null;

/** A press blurs the editor, and so ends the bar, before its click has
 * landed: the page must not move under it. */
function clearWhenLeft() {
  if (bars > 0 || stripIsHeld()) return;
  stopWaiting?.();
  stopWaiting = null;
  document.documentElement.style.removeProperty(ROOM);
}

/** For a bar as it comes up; returns what it calls as it goes. */
export function takeKeyboardRoom(): () => void {
  bars++;
  stopWaiting ??= onStripHold(clearWhenLeft);
  return () => {
    bars--;
    clearWhenLeft();
  };
}

export function setKeyboardRoom(px: number): void {
  document.documentElement.style.setProperty(ROOM, `${px}px`);
}
