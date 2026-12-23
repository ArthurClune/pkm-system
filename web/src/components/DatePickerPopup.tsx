// pattern: Imperative Shell
// The month-grid date picker, and the popup BlockInput shows it in for /date
// and /todo. In that popup it is mouse-only BY DESIGN: every press acts on
// mousedown and cancels it (the AutocompletePopup row trick) so the block
// textarea never loses focus — BlockInput stays mounted and the pick can
// ride the normal setText draft path, unlike /upload's focus-stealing native
// dialog. Keyboard access there is Escape-to-close, handled by BlockInput.
import { useLayoutEffect, useRef, useState, type MouseEvent,
         type ReactNode } from "react";
import type { IsoDate } from "../api/brands";
import {
  addDays, dateOfIso, isoDate, isoDateOrNull, nextMonday,
} from "../grammar/isoDate";
import { calendarWeeks, monthLabel, WEEKDAY_HEADERS } from "../outline/calendar";
import { placeUnderAnchor } from "../popoverPosition";

type PickHandler =
  | { kind: "link"; onPick: (d: IsoDate) => void }
  | { kind: "due"; onPick: (d: IsoDate | null) => void };

/** The month grid, with the due choices above it when `kind` is "due". */
export function DatePicker(props: {
  today: IsoDate;
  /** Marked in the grid; its month opens first. */
  selected: IsoDate | null;
  /** "keep-focus": acts on mousedown and never takes focus.
   *  "focusable": acts on click, so Tab, Enter and Space work. */
  press: "keep-focus" | "focusable";
} & PickHandler): ReactNode {
  const { today, selected } = props;
  const [view, setView] = useState(() => {
    const d = dateOfIso(selected ?? today);
    return { year: d.getFullYear(), month: d.getMonth() };
  });
  const move = (delta: number) => {
    const d = new Date(view.year, view.month + delta, 1);
    setView({ year: d.getFullYear(), month: d.getMonth() });
  };
  const press = (act: () => void) => props.press === "focusable"
    ? { onClick: act }
    : { onMouseDown: (e: MouseEvent) => { e.preventDefault(); act(); } };
  return (
    <div className="date-picker">
      {props.kind === "due" && (
        <div className="date-picker-choices">
          {([
            ["Today", today],
            ["Tomorrow", addDays(today, 1)],
            ["Next week", nextMonday(today)],
            ["No date", null],
          ] as const).map(([label, due]) => (
            <button key={label} type="button" className="btn-secondary"
                    {...press(() => props.onPick(due))}>
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="date-picker-header">
        <button type="button" aria-label="previous month"
                {...press(() => move(-1))}>‹</button>
        <span>{monthLabel(view.year, view.month)}</span>
        <button type="button" aria-label="next month"
                {...press(() => move(1))}>›</button>
      </div>
      <div className="date-picker-grid">
        {WEEKDAY_HEADERS.map((h) => (
          <span key={h} className="date-picker-dow">{h}</span>
        ))}
        {calendarWeeks(view.year, view.month).flat().map((cell) => {
          // Null beside the first and last months a date can name.
          const day = isoDateOrNull(cell.date);
          return (
            <button key={cell.date.getTime()} type="button"
                    disabled={day === null}
                    className={"date-picker-day"
                      + (cell.inMonth ? "" : " outside")
                      + (day === today ? " today" : "")
                      + (day !== null && day === selected ? " selected" : "")}
                    aria-current={day === today ? "date" : undefined}
                    aria-pressed={day !== null && day === selected
                      ? true : undefined}
                    {...press(() => { if (day !== null) props.onPick(day); })}>
              {cell.day}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Distance kept between the popup and the edges of what is visible. */
const VIEWPORT_MARGIN = 12;
/** What a scroll to the popup leaves above it: the end of its block. */
const LINE_ROOM = 40;

/** The part of the window the reader can see, in getBoundingClientRect's
 * coordinates. An on-screen keyboard shrinks only the visual viewport, and
 * the phone's keyboard bar sits on top of the keyboard. */
function visibleArea() {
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

/** The picker beside the block being edited: under it, or above it when only
 * that fits. Where neither does it stays under, so it never covers the
 * block, and is scrolled to. */
export function DatePickerPopup(
  props: { selected: IsoDate | null } & PickHandler,
): ReactNode {
  const [today] = useState(() => isoDate(new Date()));
  const ref = useRef<HTMLDivElement | null>(null);
  // Offsets from the block; `top` undefined leaves the stylesheet's "under".
  const [place, setPlace] =
    useState<{ left: number; top?: number; scroll?: boolean }>({ left: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el?.parentElement) return;
    const { width, height } = el.getBoundingClientRect();
    const block = el.parentElement.getBoundingClientRect();
    const seen = visibleArea();
    const pos = placeUnderAnchor({
      anchor: { left: block.left - seen.left, top: block.top - seen.top,
                bottom: block.bottom - seen.top },
      width, height, viewportWidth: seen.width,
      viewportHeight: seen.bottom - seen.top,
      margin: VIEWPORT_MARGIN, gap: 0,
    });
    const top = pos.y + seen.top;
    setPlace({
      left: pos.x + seen.left - block.left,
      top: top + height <= block.top ? top - block.top : undefined,
      scroll: top + height > block.top && top < block.bottom,
    });
  }, []);
  // After the commit that applied `left`, so it cannot scroll sideways.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!place.scroll || !el || !("scrollIntoView" in el)) return;
    const seen = visibleArea();
    el.style.scrollMarginTop = `${seen.top + LINE_ROOM}px`;
    el.style.scrollMarginBottom =
      `${document.documentElement.clientHeight - seen.bottom + VIEWPORT_MARGIN}px`;
    el.scrollIntoView({ block: "nearest" });
  }, [place]);
  return (
    // The buttons cancel their own mousedown; this covers the gaps.
    <div className="date-picker-popup" role="dialog" ref={ref}
         style={{ left: place.left, top: place.top }}
         aria-label={props.kind === "due" ? "due date" : "pick a date"}
         onMouseDown={(e) => e.preventDefault()}>
      <DatePicker today={today} press="keep-focus" {...props} />
    </div>
  );
}
