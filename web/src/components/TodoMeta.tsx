// pattern: Imperative Shell
// The status label and due chip at the end of a todo block's text. The chip
// is its own component so that only a dated todo watches the day. Where the
// block can be edited it is a button that opens the date picker.
import { useContext, useEffect, useRef, useState,
         type ReactNode, type RefObject } from "react";
import type { IsoDate } from "../api/brands";
import { BlockEditContext } from "../contexts";
import type { TodoState } from "../grammar/scan";
import { Popover } from "../Popover";
import { island } from "../tables/island";
import { useToday } from "../useToday";
import { DatePicker } from "./DatePickerPopup";
import { dueLabel, dueTone } from "./dueLabel";

const STATE_LABELS: Partial<Record<TodoState, string>> = {
  DOING: "Doing", WAITING: "Waiting",
};

const chipClass = (tone: ReturnType<typeof dueTone>) =>
  tone === "plain" ? "todo-due" : `todo-due ${tone}`;

function DueChip({ state, due }: { state: TodoState; due: IsoDate }) {
  const today = useToday();
  const tone = dueTone(due, today, state);
  return (
    <span className={chipClass(tone)}>
      <span className="visually-hidden">
        {tone === "overdue" ? "Overdue, due " : "due "}
      </span>
      {dueLabel(due, today)}
    </span>
  );
}

type Anchor = { x: number; y: number; above: number };

/** Between the chip and its popover. */
const GAP = 4;

/** The chip as a button that opens the date picker; "No date" without a
 * date. Holds the open state itself, so opening one renders no other chip or
 * row, and an edit context going away takes the popover with it. `typed` are
 * the words the date was read from, for its name; `children` show in place of
 * the day. */
export function DueButton({ state, due, typed, onPick, children }: {
  state: TodoState; due: IsoDate | null; typed?: string | null;
  onPick: (day: IsoDate | null) => void;
  children?: ReactNode;
}) {
  const today = useToday();
  const tone = due === null ? "plain" : dueTone(due, today, state);
  const label = due === null ? "No date" : dueLabel(due, today);
  const prefix = due === null ? ""
    : tone === "overdue" ? "Overdue, due " : "Due ";
  const chip = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  return (
    <span {...island}
          onKeyDown={(e) => {
            // The island would keep Escape from Popover's own listener.
            if (anchor && e.key === "Escape") {
              e.preventDefault();
              setAnchor(null);
            }
            island.onKeyDown(e);
          }}>
      <button type="button" ref={chip} className={chipClass(tone)}
              aria-label={`${prefix}${label}${
                typed ? ` (${typed})` : ""}, change date`}
              aria-haspopup="dialog" aria-expanded={anchor !== null}
              // Popover would close on the press, and the click reopen it.
              onMouseDown={(e) => { if (anchor) e.stopPropagation(); }}
              onClick={(e) => {
                if (anchor) {
                  e.currentTarget.focus();
                  setAnchor(null);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                setAnchor({ x: rect.left, y: rect.bottom + GAP,
                            above: rect.top - GAP });
              }}>
        {children || label}
      </button>
      {anchor && (
        <DuePopover anchor={anchor} today={today} due={due} chip={chip}
                    onPick={onPick}
                    onClose={() => setAnchor(null)} />
      )}
    </span>
  );
}

function DuePopover({ anchor, today, due, chip, onPick, onClose }: {
  anchor: Anchor; today: IsoDate; due: IsoDate | null;
  chip: RefObject<HTMLButtonElement | null>;
  onPick: (day: IsoDate | null) => void; onClose: () => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // the first button is Today
    content.current?.querySelector("button")?.focus({ preventScroll: true });
  }, []);
  const closeToChip = () => {
    if (content.current?.contains(document.activeElement)) {
      chip.current?.focus();
    }
    onClose();
  };
  return (
    <Popover label="due date" {...anchor} onClose={onClose} remeasure={[]}>
      {/* Focusable because WebKit focuses not a pressed button but its
          nearest focusable parent: without one, focus leaves the popover. */}
      <div ref={content} {...island} className="due-popover" tabIndex={-1}
           onKeyDown={(e) => {
             // As on the chip: the island stops Escape here too.
             if (e.key === "Escape") {
               e.preventDefault();
               closeToChip();
             }
             island.onKeyDown(e);
           }}>
        <DatePicker kind="due" press="focusable" today={today} selected={due}
                    onPick={(day) => { closeToChip(); onPick(day); }} />
      </div>
    </Popover>
  );
}

export function TodoMeta(
  { state, due }: { state: TodoState; due: IsoDate | null },
) {
  const edit = useContext(BlockEditContext);
  const label = STATE_LABELS[state];
  return (
    <span className="todo-meta">
      {label && <span className="todo-state">{label}</span>}
      {label && due && " "}
      {due && (edit
        ? <DueButton state={state} due={due} onPick={edit.setDue} />
        : <DueChip state={state} due={due} />)}
    </span>
  );
}
