// pattern: Imperative Shell
// A todo's date in the Todos table. One button whether it has a date or not,
// so that an open picker stays when another device sets or clears it.
import type { IsoDate } from "../api/brands";
import { DateButton, dueFace } from "../components/TodoMeta";
import type { TodoState } from "../grammar/scan";
import { useToday } from "../useToday";

export function RowDate({ state, due, describedBy, onPick }: {
  state: TodoState; due: IsoDate | null; describedBy: string;
  onPick: (day: IsoDate | null) => void;
}) {
  const today = useToday();
  const face = due !== null ? dueFace(state, due, today)
    : { className: "todo-unset", "aria-label": "Set date", children: "Set date" };
  return <DateButton face={{ ...face, "aria-describedby": describedBy }}
                     today={today} due={due} onPick={onPick} />;
}
