// pattern: Imperative Shell
// Keeps the keyboard's place on a page of rows that move when they change. A
// row that goes to another section is mounted anew there, which drops the
// focus it had, whoever changed it and however long ago.
import { useCallback, useEffect, useLayoutEffect, useRef, type FocusEvent,
         type RefObject, type SyntheticEvent } from "react";
import type { BlockUid } from "../api/brands";

/** On the element that holds a row. */
const ROW_ATTR = "data-todo-uid";

const CHECKBOX = ".todo-checkbox";
const DATE = ".todo-row-when button";
const TOPIC = ".todo-topic button";
/** The list's own, beside the due chip. */
const BUTTON = ".todo-row-when > button";
const CONTROLS = [CHECKBOX, BUTTON, DATE, TOPIC, ".todo-row-page a"];

export const CONTROL_OF =
  { toggle: CHECKBOX, due: DATE, topic: TOPIC, button: BUTTON };

/** A control by what it is, so that it can be found again. */
export interface Place {
  /** Its row, and the rows to try when that is gone; none when it is in no
   * row. */
  uids: readonly BlockUid[];
  /** Selects it in its row. */
  control?: string;
}

function find(page: HTMLElement, { uids, control }: Place): HTMLElement | null {
  const within = (el: Element | undefined, selector: string | undefined) =>
    selector === undefined ? null
      : el?.querySelector<HTMLElement>(selector) ?? null;
  const rows = [...page.querySelectorAll(`[${ROW_ATTR}]`)];
  const row = uids
    .map((uid) => rows.find((el) => el.getAttribute(ROW_ATTR) === uid))
    .find((el) => el !== undefined);
  // The list's button may be gone once a row has a date.
  const other = control === BUTTON ? within(row, DATE) : null;
  return within(row, control) ?? other ?? within(row, CHECKBOX);
}

/** The control the keyboard is on gets the focus back when a commit takes it
 * off the page; `fallback` gets it when its place is gone too, and `outside`
 * when all of the page is. */
export function useRowFocus(fallback: RefObject<HTMLElement | null>,
                            outside?: RefObject<HTMLElement | null>) {
  const page = useRef<HTMLElement>(null);
  const pointer = useRef(false);
  const held = useRef<(Place & { el: Element }) | null>(null);
  /** Whether the commit at hand comes from a press on the page. */
  const own = useRef(false);
  const noticed = useRef<Place>({ uids: [] });

  useEffect(() => {
    const down = () => { pointer.current = true; held.current = null; };
    const key = () => { pointer.current = false; };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, []);

  useLayoutEffect(() => {
    const lost = held.current;
    if (lost === null || lost.el.isConnected) return;
    held.current = null;
    if (document.activeElement !== document.body) return;
    const control = page.current && find(page.current, lost);
    // Another device's change must not move what is being read.
    (control ?? fallback.current ?? outside?.current)
      ?.focus({ preventScroll: !own.current });
    if (control) held.current = { ...lost, el: control };
  });

  /** React sends these what happens in a row's popover too, wherever that
   * is in the DOM. A key as well as the focus, since a control that was
   * clicked may then be used by keyboard. */
  const holds = (placeOf: (el: Element, inside: boolean) => Place) => {
    const hold = (e: SyntheticEvent<Element>) => {
      if (pointer.current || !(e.target instanceof Element)) return;
      held.current = {
        ...placeOf(e.target, e.currentTarget.contains(e.target)),
        el: e.target,
      };
    };
    return { onFocusCapture: hold, onKeyDownCapture: hold };
  };

  /** For the element around everything; what is in it overrides its place. */
  const pageProps = {
    ref: page,
    ...holds(() => ({ uids: [] })),
    // Enter and Space click too. React commits before the timer runs.
    onClickCapture: () => {
      own.current = true;
      setTimeout(() => { own.current = false; }, 0);
    },
    // A control that is taken off the page has nowhere the focus went.
    onBlurCapture: (e: FocusEvent) => {
      if (e.relatedTarget !== null) held.current = null;
    },
  };
  /** `list` is the uids of the row's list, in order. */
  const rowProps = (uid: BlockUid, list: readonly BlockUid[]) => ({
    [ROW_ATTR]: uid,
    ...holds((el, inside) => ({
      // From a popover to no row: what is typed there would go on to act on
      // the control that got the focus.
      uids: inside ? list.slice(list.indexOf(uid)) : [],
      control: CONTROLS.find((selector) => el.matches(selector)),
    })),
  });
  const noticeProps = holds(() => noticed.current);

  /** Says what the notice is about: where the keyboard goes from it. */
  const noticeIsAbout = useCallback((place: Place) => {
    noticed.current = place;
  }, []);
  return { pageProps, rowProps, noticeProps, noticeIsAbout };
}
