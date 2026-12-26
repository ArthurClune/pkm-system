// pattern: Imperative Shell
// Whether a block is being edited in an outline, wherever that is, or a press
// or a drag lasts: the due strip then stands still, and so does the room under
// the page (keyboardRoom.ts). Read from the page's focus, since the outlines
// keep it to themselves.
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useDnd } from "../dnd/DndContext";
import { isHeld, pressSign, stepHold, still, UNHELD, type Hold,
         type HoldEvent } from "./stripHold";

const EDITOR = "textarea.block-input, textarea.cell-editor";

const listeners = new Set<() => void>();
let hold: Hold = UNHELD;
let timer: ReturnType<typeof setTimeout> | undefined;

const openEditor = () =>
  document.activeElement?.closest<HTMLElement>(EDITOR) ?? null;

function tell(event: HoldEvent) {
  const before = isHeld(hold);
  hold = stepHold(hold, event);
  if (isHeld(hold) !== before) listeners.forEach((listener) => listener());
}

/** In a task of its own: a click follows mouseup in its task, a drop is still
 * to be handled, and from one block to the next no editor has the focus for a
 * moment. */
function settle() {
  clearTimeout(timer);
  timer = setTimeout(
    () => tell({ t: "settle", editing: openEditor() !== null }), 0);
}

const focusIn = () => { if (openEditor()) tell({ t: "edit" }); };
const end = () => {
  if (hold.press !== "on") return;
  tell({ t: "end" });
  settle();
};
function press(e: Event) {
  // Every element's blur is heard here too.
  if (e.type === "blur" && e.target !== e.currentTarget) return;
  const sign = pressSign(e);
  if (sign === "end") end();
  if (sign !== "down") return;
  tell({ t: "down" });
  // On the handle, as one that has left the page is not heard from here.
  if (e.type === "dragstart") {
    e.target?.addEventListener("dragend", press, { once: true });
  }
}

const PRESS_EVENTS = ["mousedown", "mouseup", "mousemove", "dragstart",
                      "drop", "contextmenu", "keydown", "blur"];
const heard: [string, (e: Event) => void][] = [
  ["focusin", focusIn], ["focusout", settle],
  ...PRESS_EVENTS.map((type): [string, typeof press] => [type, press])];

/** Tells `listener` of each change of `stripIsHeld`. */
export function onStripHold(listener: () => void): () => void {
  if (listeners.size === 0) {
    hold = { ...UNHELD, editing: openEditor() !== null };
    for (const [type, on] of heard) window.addEventListener(type, on, true);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    clearTimeout(timer);
    for (const [type, on] of heard) window.removeEventListener(type, on, true);
  };
}

// Nothing is told to `hold` before the first strip subscribes.
export const stripIsHeld = () =>
  listeners.size === 0 ? openEditor() !== null : isHeld(hold);

export function useStripHold(): boolean {
  const held = useSyncExternalStore(onStripHold, stripIsHeld);
  // Files from outside the app press nothing on the page.
  const { drag } = useDnd();
  return held || drag?.kind === "files";
}

/** `value`, or while `held` what it was before; `first` is what counts as
 * that on mount. */
export function useStill<T>(value: T, held: boolean, first = value): T {
  const shown = useRef(first);
  const now = still(held, shown.current, value);
  useLayoutEffect(() => { shown.current = now; });
  return now;
}

/** An editor calls this once it is off the page: a browser need not send
 * focusout for an element that was removed. */
export const editorGone = settle;

/** For a click elsewhere, in case the browser leaves the focus where it
 * was. */
export function leaveEditor(): void {
  openEditor()?.blur();
}
