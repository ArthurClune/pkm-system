// pattern: Functional Core
// Which todos are listed where, given what day it is: the Todos page's
// sections, its overdue count and a daily note's strip.

import type { BlockUid, CanonicalTitle, IsoDate,
              RawTitle } from "../api/brands";
import { addDays, isoDateOrNull } from "../grammar/isoDate";
import { todoOf } from "../grammar/todo";
import { dateForTitle, titleForDate } from "../replica/daily";

export interface TodoEntry {
  uid: BlockUid;
  text: string;
  page_title: CanonicalTitle;
  created_at: number | null;
  updated_at: number | null;
}

export type SectionId =
  "overdue" | "today" | "next7" | "later" | "none" | "done";

export interface TodoSection { id: SectionId; entries: TodoEntry[] }

const ORDER: readonly SectionId[] =
  ["overdue", "today", "next7", "later", "none", "done"];

const DONE_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

interface Open { entry: TodoEntry; due: IsoDate | null }

const openTodos = (entries: readonly TodoEntry[]): Open[] =>
  entries.flatMap((entry) => {
    const todo = todoOf(entry.text);
    return todo && todo.state !== "DONE" ? [{ entry, due: todo.due }] : [];
  });

/** By due date, then page; the sort is stable, so a page keeps the order
 * given. */
function byDueThenPage(a: Open, b: Open): number {
  return (a.due ?? "").localeCompare(b.due ?? "")
    || a.entry.page_title.localeCompare(b.entry.page_title);
}

function openSection(due: IsoDate | null, today: IsoDate): SectionId {
  if (due === null) return "none";
  if (due < today) return "overdue";
  if (due === today) return "today";
  return due <= addDays(today, 7) ? "next7" : "later";
}

/** Finished within the last week, newest change first. */
function recentlyDone(
  entries: readonly TodoEntry[], nowMs: number,
): TodoEntry[] {
  return entries
    .filter((e) => todoOf(e.text)?.state === "DONE" && e.updated_at !== null
      && nowMs - e.updated_at <= DONE_KEPT_MS)
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
}

export function todoSections(
  entries: readonly TodoEntry[], today: IsoDate, nowMs: number,
): TodoSection[] {
  const open = openTodos(entries).sort(byDueThenPage);
  return ORDER
    .map((id) => ({
      id,
      entries: id === "done"
        ? recentlyDone(entries, nowMs)
        : open.filter((o) => openSection(o.due, today) === id)
          .map((o) => o.entry),
    }))
    .filter((section) => section.entries.length > 0);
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

/** What a daily note's strip lists: for today's note everything open and due
 * by today, for a later day what is due that day. */
export function stripEntries(
  entries: readonly TodoEntry[], note: "today" | IsoDate, today: IsoDate,
): TodoEntry[] {
  const day = note === "today" ? today : note;
  if (day < today) return [];
  return openTodos(entries)
    .filter((o) => o.due !== null
      && (day === today ? o.due <= day : o.due === day))
    .sort(byDueThenPage)
    .map((o) => o.entry);
}

/** The strip's `rows` in a few words, without the finished ones. */
export function stripSummary(
  rows: readonly TodoEntry[], note: "today" | IsoDate, today: IsoDate,
): string {
  const left = stripEntries(rows, note, today);
  if (note !== "today") {
    return left.length > 0 ? `${left.length} due` : "Nothing left for this day";
  }
  const overdue = overdueCount(left, today);
  const counts = [[overdue, "overdue"], [left.length - overdue, "today"]]
    .flatMap(([count, name]) => count === 0 ? [] : [`${count} ${name}`]);
  return counts.join(", ") || "Nothing left for today";
}

/** `next`, but the row of the block being `edited` neither comes nor goes: a
 * half-typed marker is no todo for a moment, and a row that came above the
 * outline would move the line being typed. `shown` is what the strip lists
 * now, null before it has listed anything. */
export function holdEdited({ shown, next, entries, edited }: {
  shown: readonly TodoEntry[] | null;
  next: readonly TodoEntry[];
  entries: readonly TodoEntry[];
  edited: BlockUid | null;
}): readonly TodoEntry[] {
  if (edited === null || shown === null) return next;
  const isEdited = (e: TodoEntry) => e.uid === edited;
  const at = shown.findIndex(isEdited);
  if (at < 0) return next.filter((e) => !isEdited(e));
  if (next.some(isEdited)) return next;
  const kept = entries.find(isEdited) ?? shown[at];
  return [...next.slice(0, at), kept, ...next.slice(at)];
}
