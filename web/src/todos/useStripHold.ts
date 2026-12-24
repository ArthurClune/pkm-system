// pattern: Imperative Shell
// Whether a block is being edited in an outline, wherever that is, or a press
// lasts: the due strip then stands still. Read from the page's focus, since
// the outlines keep it to themselves.
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { isHeld, stepHold, still, UNHELD, type Hold,
         type HoldEvent } from "./stripHold";

const EDITOR = "textarea.block-input, textarea.cell-editor";

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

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
/** A modifier belongs to the click: where a held one repeats, it would end
 * the press of each Ctrl-click. */
const key = (e: KeyboardEvent) => { if (!MODIFIERS.has(e.key)) end(); };
/** Every element's blur is heard here too. */
const blur = (e: FocusEvent) => { if (e.target === e.currentTarget) end(); };

type Heard = { [K in keyof WindowEventMap]?: (e: WindowEventMap[K]) => void };
/** A release can go unheard: over an embedded frame, or taken by a menu or a
 * drag. So a press ends at any sign that it is over. */
const HEARD: Heard = {
  focusin: focusIn, focusout: settle, mousedown: down, mouseup: end,
  mousemove: move, keydown: key, blur, contextmenu: end, drop: end,
  dragend: end, pointercancel: end,
};
const heard = Object.entries(HEARD) as [string, EventListener][];

function subscribe(listener: () => void): () => void {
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
const read = () => listeners.size === 0 ? openEditor() !== null : isHeld(hold);

export function useStripHold(): boolean {
  return useSyncExternalStore(subscribe, read);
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
