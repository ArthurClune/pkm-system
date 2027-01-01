// pattern: Imperative Shell
// Keeps the line being typed, and what is open beside it, where they can be
// seen. One effect does both, since the scroll that brings the line back would
// carry off a popup already placed.
import { useEffect, useLayoutEffect, useReducer, useRef,
         type RefObject } from "react";
import { flushSync } from "react-dom";
import { caretLineBox } from "../outline/caretDisplayLine";
import { placeList, placePicker, type Placed } from "../placeByBlock";
import { visibleArea } from "../visibleArea";

/** Between the line and the bar. */
const GAP = 4;

/** Scrolls the caret's line clear of the phone's keyboard bar. The browser
 * scrolls only until the caret is in the window, and does not know that the
 * bar covers its foot. `scroll-padding-bottom` would tell desktop engines, but
 * iOS Safari ignores it here: the app around the page does its scrolling. */
function showLineAboveBar(el: HTMLTextAreaElement) {
  const line = caretLineBox(el, el.selectionEnd);
  if (line === null || !("scrollIntoView" in el)) return;
  const box = el.getBoundingClientRect();
  const { bottom: foot } = visibleArea();
  if (box.top + line.bottom + GAP <= foot) return;
  // Margins that make the line and the covered strip the scrolled-to box, so
  // that whatever scrolls around the block, a sidebar too, does it.
  const covered = document.documentElement.clientHeight - foot + GAP;
  el.style.scrollMarginTop = `${-line.top}px`;
  el.style.scrollMarginBottom = `${covered - (box.height - line.bottom)}px`;
  el.scrollIntoView({ block: "nearest" });
  el.style.scrollMarginTop = el.style.scrollMarginBottom = "";
}

interface View { top: number; height: number; scale: number }

const viewOf = (vv: VisualViewport): View =>
  ({ top: vv.offsetTop, height: vv.height, scale: vv.scale });

/** Whether the middle of the caret's line could be seen in `view`. The bar's
 * height is used, not its place, which changes only with the next render. */
function lineShowsIn(view: View, el: HTMLTextAreaElement): boolean {
  const line = caretLineBox(el, el.selectionEnd);
  if (line === null) return false;
  const middle = el.getBoundingClientRect().top + (line.top + line.bottom) / 2;
  const bar = document.querySelector<HTMLElement>(".keyboard-bar");
  return middle > view.top
    && middle < view.top + view.height - (bar?.offsetHeight ?? 0);
}

/** `followLine`: a keyboard bar covers the foot of the window. The line is
 * then shown as the editor opens, on `edited`, and when an on-screen keyboard
 * takes the place where it was in sight. Never otherwise, or the reader could
 * not scroll away from it. */
export function useEditorPlacement(
  input: RefObject<HTMLTextAreaElement | null>, followLine: boolean,
): {
  list: RefObject<HTMLDivElement | null>;
  picker: RefObject<HTMLDivElement | null>;
  /** The user changed the text here. */
  edited: () => void;
} {
  const list = useRef<HTMLDivElement | null>(null);
  const picker = useRef<HTMLDivElement | null>(null);
  const listWas = useRef<Placed | null>(null);
  const pickerWas = useRef<HTMLDivElement | null>(null);
  const [state, renderAgain] = useReducer(
    ({ shows }: { shows: number }, show: boolean) =>
      ({ shows: shows + Number(show) }), { shows: 0 });
  const shown = useRef(0);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    if (state.shows !== shown.current) {
      shown.current = state.shows;
      if (followLine) showLineAboveBar(el);
    }
    listWas.current = list.current
      && placeList(list.current, el, listWas.current);
    if (picker.current && picker.current !== pickerWas.current) {
      placePicker(picker.current, el);
    }
    pickerWas.current = picker.current;
  });

  // Passive, and after useBlockDraft's, which puts the caret in place.
  useEffect(() => {
    if (followLine && input.current) showLineAboveBar(input.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A render rather than a measurement in the listener lets the keyboard bar
  // move first: its own listener was added in a layout effect of the commit
  // that set `followLine`, and so has run. The render is not left to React,
  // which puts a resize off to a later task: a scroll by the reader before
  // that task would be undone.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let was = viewOf(vv);
    const onResize = () => {
      const now = viewOf(vv);
      // Another scale is a pinch zoom, and the reader looking elsewhere.
      const show = followLine && now.scale === was.scale
        && input.current !== null && lineShowsIn(was, input.current);
      was = now;
      if (show) flushSync(() => renderAgain(true));
      else renderAgain(false);
    };
    const onPan = () => {
      // With another height its resize is still to be told.
      if (vv.height === was.height) was = viewOf(vv);
    };
    vv.addEventListener("resize", onResize);
    vv.addEventListener("scroll", onPan);
    return () => {
      vv.removeEventListener("resize", onResize);
      vv.removeEventListener("scroll", onPan);
    };
  }, [input, followLine]);

  return { list, picker, edited: () => renderAgain(true) };
}
