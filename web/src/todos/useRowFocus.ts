// pattern: Imperative Shell
// Keeps the keyboard's place in a list whose rows move when they are changed.
// A row that goes to another section is mounted anew there, which drops the
// focus it had.
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type { BlockUid } from "../api/brands";
import type { TodoChange } from "./todoWrites";

/** On the element that holds a row. */
export const ROW_ATTR = "data-todo-uid";

const CONTROL: Record<TodoChange["kind"], string> = {
  toggle: ".todo-checkbox",
  due: ".todo-row-when button",
};

interface Move { uids: readonly BlockUid[]; kind: TodoChange["kind"] }

export function useRowFocus(fallback: RefObject<HTMLElement | null>) {
  const list = useRef<HTMLDivElement>(null);
  const pointer = useRef(false);
  const move = useRef<Move | null>(null);

  // On every commit: the change's own is the first after `follow`.
  useLayoutEffect(() => {
    const made = move.current;
    move.current = null;
    if (made === null || document.activeElement !== document.body) return;
    const rows = [...list.current?.querySelectorAll(`[${ROW_ATTR}]`) ?? []];
    const row = made.uids
      .map((uid) => rows.find((el) => el.getAttribute(ROW_ATTR) === uid))
      .find((el) => el !== undefined);
    const control = row?.querySelector<HTMLElement>(CONTROL[made.kind])
      ?? row?.querySelector<HTMLElement>(CONTROL.toggle);
    (control ?? fallback.current)?.focus();
  });

  /** Call right before a change. If the change was not made with a pointer
   * and loses the focus, it goes to the first of `uids` still listed. */
  const follow = useCallback(
    (uids: readonly BlockUid[], kind: TodoChange["kind"]) => {
      if (!pointer.current) move.current = { uids, kind };
    }, []);

  /** `listProps` goes on the element around the rows. React sends it what
   * happens in a row's date picker too, wherever that is in the DOM. */
  const listProps = {
    ref: list,
    onPointerDownCapture: () => { pointer.current = true; },
    onKeyDownCapture: () => { pointer.current = false; },
  };
  return { listProps, follow };
}
