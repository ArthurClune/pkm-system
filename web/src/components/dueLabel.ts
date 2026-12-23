// pattern: Functional Core
// The words and tone of a todo's due chip, given what day it is.

import type { IsoDate } from "../api/brands";
import { addDays, dateOfIso } from "../grammar/isoDate";
import type { TodoState } from "../grammar/scan";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function dueLabel(due: IsoDate, today: IsoDate): string {
  if (due === today) return "Today";
  if (due === addDays(today, 1)) return "Tomorrow";
  const d = dateOfIso(due);
  const day = `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === dateOfIso(today).getFullYear()
    ? day : `${day} ${d.getFullYear()}`;
}

/** A finished todo is never late. */
export function dueTone(
  due: IsoDate, today: IsoDate, state: TodoState,
): "overdue" | "today" | "plain" {
  if (state === "DONE" || due > today) return "plain";
  return due === today ? "today" : "overdue";
}
