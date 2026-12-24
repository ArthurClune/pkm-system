// pattern: Imperative Shell
// Whether a block is being edited in an outline, wherever that is, or a press
// lasts: the due strip then stands still. Read from the page's focus, since
// the outlines keep it to themselves.
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { isHeld, stepHold, UNHELD, type Hold,
         type HoldEvent } from "./heldRows";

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
const down = () => tell({ t: "down" });
const end = () => {
  if (hold.press !== "on") return;
  tell({ t: "end" });
  settle();
};
const move = (e: MouseEvent) => { if (e.buttons === 0) end(); };
/** Every element's blur is heard here too. */
const blur = (e: FocusEvent) => { if (e.target === e.currentTarget) end(); };

/** What ends a press. A release can go unheard: over an embedded frame, or
 * taken by a menu or a drag. */
const ENDS = ["mouseup", "contextmenu", "drop", "dragend", "pointercancel",
              "keydown"];

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    hold = { ...UNHELD, editing: openEditor() !== null };
    window.addEventListener("focusin", focusIn, true);
    window.addEventListener("focusout", settle, true);
    window.addEventListener("mousedown", down, true);
    window.addEventListener("mousemove", move, true);
    window.addEventListener("blur", blur, true);
    for (const type of ENDS) window.addEventListener(type, end, true);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    clearTimeout(timer);
    window.removeEventListener("focusin", focusIn, true);
    window.removeEventListener("focusout", settle, true);
    window.removeEventListener("mousedown", down, true);
    window.removeEventListener("mousemove", move, true);
    window.removeEventListener("blur", blur, true);
    for (const type of ENDS) window.removeEventListener(type, end, true);
  };
}

// Nothing is told to `hold` before the first strip subscribes.
const read = () => listeners.size === 0 ? openEditor() !== null : isHeld(hold);

export function useStripHold(): boolean {
  return useSyncExternalStore(subscribe, read);
}

/** `value`, or while `held` what it was before. */
export function useStill<T>(value: T, held: boolean): T {
  const shown = useRef(value);
  const now = held ? shown.current : value;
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
