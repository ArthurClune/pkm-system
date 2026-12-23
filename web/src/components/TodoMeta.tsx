// pattern: Imperative Shell
// The status label and due chip at the end of a todo block's text. The chip
// is its own component so that only a dated todo watches the day.
import type { IsoDate } from "../api/brands";
import type { TodoState } from "../grammar/scan";
import { useToday } from "../useToday";
import { dueLabel, dueTone } from "./dueLabel";

const STATE_LABELS: Partial<Record<TodoState, string>> = {
  DOING: "Doing", WAITING: "Waiting",
};

function DueChip({ state, due }: { state: TodoState; due: IsoDate }) {
  const today = useToday();
  const tone = dueTone(due, today, state);
  return (
    <span className={tone === "plain" ? "todo-due" : `todo-due ${tone}`}>
      <span className="visually-hidden">
        {tone === "overdue" ? "Overdue, due " : "due "}
      </span>
      {dueLabel(due, today)}
    </span>
  );
}

export function TodoMeta(
  { state, due }: { state: TodoState; due: IsoDate | null },
) {
  const label = STATE_LABELS[state];
  return (
    <span className="todo-meta">
      {label && <span className="todo-state">{label}</span>}
      {label && due && " "}
      {due && <DueChip state={state} due={due} />}
    </span>
  );
}
