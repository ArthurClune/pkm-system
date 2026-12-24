// pattern: Functional Core
// The words and tone of a todo's due chip, given what day it is.

import type { IsoDate } from "../api/brands";
import { addDays, dateOfIso, nextMonday } from "../grammar/isoDate";
import type { TodoState } from "../grammar/scan";
import { MONTHS } from "../outline/blockStamps";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function dueLabel(due: IsoDate, today: IsoDate): string {
  if (due === today) return "Today";
  if (due === addDays(today, 1)) return "Tomorrow";
  const d = dateOfIso(due);
  const day = `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === dateOfIso(today).getFullYear()
    ? day : `${day} ${d.getFullYear()}`;
}

/** The days offered by a button of their own, by its label. */
export const quickDays = (today: IsoDate): [string, IsoDate][] => [
  ["Today", today],
  ["Tomorrow", addDays(today, 1)],
  ["Next week", nextMonday(today)],
];

/** A finished todo is never late. */
export function dueTone(
  due: IsoDate, today: IsoDate, state: TodoState,
): "overdue" | "today" | "plain" {
  if (state === "DONE" || due > today) return "plain";
  return due === today ? "today" : "overdue";
}
