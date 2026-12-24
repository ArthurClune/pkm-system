// pattern: Functional Core
// What the app must know of the todos before it lists any: which are open and
// when they are due, how many are overdue, and which pages have a strip. In
// the entry chunk, unlike sections.ts.
import type { IsoDate, RawTitle } from "../api/brands";
import { addDays, isoDateOrNull } from "../grammar/isoDate";
import { todoOf } from "../grammar/todo";
import { dateForTitle, titleForDate } from "../replica/daily";
import type { SectionId, TodoEntry } from "./sections";

export interface Open { entry: TodoEntry; due: IsoDate | null }

export const openTodos = (entries: readonly TodoEntry[]): Open[] =>
  entries.flatMap((entry) => {
    const todo = todoOf(entry.text);
    return todo && todo.state !== "DONE" ? [{ entry, due: todo.due }] : [];
  });

export function openSection(due: IsoDate | null, today: IsoDate): SectionId {
  if (due === null) return "none";
  if (due < today) return "overdue";
  if (due === today) return "today";
  return due <= addDays(today, 7) ? "next7" : "later";
}

export function overdueCount(
  entries: readonly TodoEntry[], today: IsoDate,
): number {
  return openTodos(entries)
    .filter((o) => openSection(o.due, today) === "overdue").length;
}

/** Which strip the page `title` has: none unless it is the note of today or
 * of a later day. */
export function stripNote(
  title: RawTitle, today: IsoDate,
): "today" | IsoDate | null {
  const date = dateForTitle(title);
  // A Date takes February 30th for a day in March.
  if (date === null || titleForDate(date) !== title) return null;
  const day = isoDateOrNull(date);
  if (day === null || day < today) return null;
  return day === today ? "today" : day;
}
