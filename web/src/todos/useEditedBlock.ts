// pattern: Imperative Shell
// Which block is open in an outline's editor, wherever that outline is. Read
// from the page's focus, since the outlines keep it to themselves.
//
// A press elsewhere ends the editing on its way down. What was held still
// meanwhile must not move under the pointer, which would lose the click, so
// the block counts as edited until the press is over.
import { useSyncExternalStore } from "react";
import type { BlockUid } from "../api/brands";
import { parseBlockUid } from "../ids";

const listeners = new Set<() => void>();
/** While a press lasts, the block edited when it began. */
let pressed: { uid: BlockUid | null } | null = null;

function read(): BlockUid | null {
  if (pressed !== null) return pressed.uid;
  const uid = document.activeElement?.closest("textarea.block-input")
    ?.closest("[data-uid]")?.getAttribute("data-uid");
  return uid ? parseBlockUid(uid) : null;
}

const changed = () => { listeners.forEach((listener) => listener()); };
const down = () => { pressed ??= { uid: read() }; };
// After the click, which follows mouseup in its task.
const up = () => {
  setTimeout(() => {
    pressed = null;
    changed();
  }, 0);
};

const EVENTS: [string, () => void][] = [
  ["focusin", changed], ["focusout", changed], ["mousedown", down],
  // A press that became a drag ends without a mouseup.
  ["mouseup", up], ["dragend", up],
];

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    for (const [type, fn] of EVENTS) window.addEventListener(type, fn, true);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    for (const [type, fn] of EVENTS) window.removeEventListener(type, fn, true);
    pressed = null;
  };
}

export function useEditedBlock(): BlockUid | null {
  return useSyncExternalStore(subscribe, read);
}
