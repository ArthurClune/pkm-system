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
import { addDays, dateOfIso, isoDate, nextMonday } from "../grammar/isoDate";
import { calendarWeeks, monthLabel, WEEKDAY_HEADERS } from "../outline/calendar";
import { clampPopoverPosition } from "../popoverPosition";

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
          const day = isoDate(cell.date);
          return (
            <button key={day} type="button"
                    className={"date-picker-day"
                      + (cell.inMonth ? "" : " outside")
                      + (day === today ? " today" : "")
                      + (day === selected ? " selected" : "")}
                    aria-current={day === today ? "date" : undefined}
                    aria-pressed={day === selected ? true : undefined}
                    {...press(() => props.onPick(day))}>
              {cell.day}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Distance kept between the popup and the window's side edges. */
const VIEWPORT_MARGIN = 12;

/** The picker under the block being edited. */
export function DatePickerPopup(
  props: { selected: IsoDate | null } & PickHandler,
): ReactNode {
  const [today] = useState(() => isoDate(new Date()));
  // Under a deeply indented block on a phone the popup would run off the
  // right edge and make the page scroll sideways.
  const ref = useRef<HTMLDivElement | null>(null);
  const [left, setLeft] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    setLeft(clampPopoverPosition({
      x: rect.left, y: rect.top, width: rect.width, height: rect.height,
      viewportWidth: clientWidth, viewportHeight: clientHeight,
      margin: VIEWPORT_MARGIN,
    }).x - rect.left);
  }, []);
  return (
    // The buttons cancel their own mousedown; this covers the gaps.
    <div className="date-picker-popup" role="dialog" ref={ref} style={{ left }}
         aria-label={props.kind === "due" ? "due date" : "pick a date"}
         onMouseDown={(e) => e.preventDefault()}>
      <DatePicker today={today} press="keep-focus" {...props} />
    </div>
  );
}
