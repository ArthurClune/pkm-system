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
import { PopoverButton } from "./PopoverButton";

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

/** The chip as a button that opens the date picker. */
function DueButton({ state, due, onPick }: {
  state: TodoState; due: IsoDate; onPick: (day: IsoDate | null) => void;
}) {
  const today = useToday();
  const tone = dueTone(due, today, state);
  const label = dueLabel(due, today);
  return (
    // the first button is Today
    <PopoverButton dialog="due date" start="button"
                   className={chipClass(tone)} label={label}
                   name={`${tone === "overdue" ? "Overdue, due" : "Due"} ${
                     label}, change date`}>
      {({ close }) => (
        <DatePicker kind="due" press="focusable" today={today} selected={due}
                    onPick={(day) => { close(); onPick(day); }} />
      )}
    </PopoverButton>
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
