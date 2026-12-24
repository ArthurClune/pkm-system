// pattern: Imperative Shell
// The status label and due chip at the end of a todo block's text. The chip
// is its own component so that only a dated todo watches the day. Where the
// block can be edited it is a button that opens the date picker.
import { useContext } from "react";
import type { IsoDate } from "../api/brands";
import { BlockEditContext } from "../contexts";
import type { TodoState } from "../grammar/scan";
import { useToday } from "../useToday";
import { DatePicker } from "./DatePickerPopup";
import { dueLabel, dueTone } from "./dueLabel";
import { PopoverButton, type Face } from "./PopoverButton";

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

/** The chip as a button. */
export function dueFace(state: TodoState, due: IsoDate, today: IsoDate): Face {
  const tone = dueTone(due, today, state);
  const label = dueLabel(due, today);
  return {
    className: chipClass(tone), children: label,
    "aria-label":
      `${tone === "overdue" ? "Overdue, due" : "Due"} ${label}, change date`,
  };
}

/** A button that opens the date picker. */
export function DateButton({ face, today, due, onPick }: {
  face: Face; today: IsoDate; due: IsoDate | null;
  onPick: (day: IsoDate | null) => void;
}) {
  return (
    <PopoverButton dialog="due date" face={face}>
      {({ close }) => (
        <DatePicker kind="due" press="focusable" today={today} selected={due}
                    onPick={(day) => { close(); onPick(day); }} />
      )}
    </PopoverButton>
  );
}

function DueButton({ state, due, onPick }: {
  state: TodoState; due: IsoDate; onPick: (day: IsoDate | null) => void;
}) {
  const today = useToday();
  return <DateButton face={dueFace(state, due, today)} today={today} due={due}
                     onPick={onPick} />;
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
