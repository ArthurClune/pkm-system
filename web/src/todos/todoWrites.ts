// pattern: Functional Core
// What a change to a todo made outside its outline writes, undoes and says.
// Every edit is made from the block's live text, which the caller finds, and
// touches only the marker.

import type { BlockUid, CanonicalTitle, IsoDate, OrderIdx } from "../api/brands";
import type { CreateOp, DeleteOp, UpdateTextOp } from "../api/ops";
import { quoteContent } from "../components/blockPresentation";
import { dueLabel } from "../components/dueLabel";
import { addDays } from "../grammar/isoDate";
import { newTodo, todoOf, toggleTodo, withDue,
         withTodoState } from "../grammar/todo";
import { orderIdxAfter, orderIdxAfterLast, orderIdxFromClock } from "../outline/orderIdx";
import { sha256Hex } from "../replica/sha256";
import { subtreeHash } from "../replica/subtreeHash";
import { titleReaderFor } from "../replica/titles";

/** Where a todo goes that names no page, as in the CLI and MCP tools. */
export const TODO_PAGE = titleReaderFor(false)("TODO");

export type TodoChange =
  | { kind: "toggle" }
  /** With `dueBefore`, only for a todo still open and due before that day. */
  | { kind: "due"; due: IsoDate | null; dueBefore?: IsoDate };

export interface TodoEdit {
  uid: BlockUid;
  title: CanonicalTitle;
  before: string;
  after: string;
}

/** Null when `change` leaves `live` as it is. */
export function planChange(
  uid: BlockUid, title: CanonicalTitle, live: string, change: TodoChange,
): TodoEdit | null {
  if (change.kind === "due" && change.dueBefore !== undefined) {
    const now = todoOf(live);
    if (!now || now.state === "DONE" || now.due === null
        || now.due >= change.dueBefore) return null;
  }
  const after = change.kind === "toggle"
    ? toggleTodo(live) : withDue(live, change.due);
  return after === null || after === live
    ? null : { uid, title, before: live, after };
}

export function editOps(edits: readonly TodoEdit[]): UpdateTextOp[] {
  return edits.map(({ uid, title, before, after }) => ({
    op: "update_text", uid, text: after,
    base_text_hash: sha256Hex(before), page_title: title,
  }));
}

/** `live` with the status and date `edit` changed put back, each only while
 * it is still what `edit` made it. */
function markerPutBack(edit: TodoEdit, live: string): string {
  const was = todoOf(edit.before);
  const made = todoOf(edit.after);
  const now = todoOf(live);
  if (!was || !made || !now) return live;
  let text = live;
  if (was.state !== made.state && now.state === made.state) {
    text = withTodoState(text, was.state);
  }
  if (was.due !== made.due && now.due === made.due) {
    text = withDue(text, was.due);
  }
  return text;
}

/** What undoing `edit` does, whose own undoing is `edit` again. */
export const reversed = (edit: TodoEdit): TodoEdit =>
  ({ ...edit, before: edit.after, after: edit.before });

/** The edit that undoes `edit` in a block that now reads `live`; null when
 * nothing of it is left to undo, or the block is unknown. */
export function planUndo(
  edit: TodoEdit, live: string | null,
): TodoEdit | null {
  if (live === null) return null;
  const after = live === edit.after ? edit.before : markerPutBack(edit, live);
  return after === live ? null : { ...edit, before: live, after };
}

const QUOTED_CHARS = 60;

/** A todo's text in quotes, without its marker, cut by code point. */
function quoted(text: string): string {
  const bare = withTodoState(text, null);
  const chars = [...(quoteContent(bare) ?? bare)];
  const shown = chars.slice(0, QUOTED_CHARS).join("");
  return chars.length > QUOTED_CHARS ? `"${shown}…"` : `"${shown}"`;
}

/** As the chip words it, but "today" inside a sentence. */
function dueWords(due: IsoDate, today: IsoDate): string {
  const label = dueLabel(due, today);
  return due === today || due === addDays(today, 1)
    ? label.toLowerCase() : label;
}

export function changeMessage(
  edits: readonly TodoEdit[], change: TodoChange, today: IsoDate,
): string {
  if (edits.length !== 1) {
    const many = `${edits.length} todos`;
    if (change.kind === "toggle") return `${many} changed`;
    return change.due === null ? `${many} with no date`
      : `${many} due ${dueWords(change.due, today)}`;
  }
  const { after } = edits[0];
  if (change.kind === "toggle") {
    const done = todoOf(after)?.state === "DONE";
    return `${done ? "Done" : "Reopened"}: ${quoted(after)}`;
  }
  return change.due === null ? `No date: ${quoted(after)}`
    : `Due ${dueWords(change.due, today)}: ${quoted(after)}`;
}

const named = (edits: readonly TodoEdit[]): string =>
  edits.length === 1 ? quoted(edits[0].after) : `${edits.length} todos`;

export function failureMessage(
  edits: readonly TodoEdit[], error: unknown,
): string {
  return `The change to ${named(edits)} failed: ${String(error)}`;
}

export function replayFailureMessage(
  kind: "Undo" | "Redo", edits: readonly TodoEdit[], error: unknown,
): string {
  return `The ${kind} for ${named(edits)} failed: ${String(error)}`;
}

/** For a list that may not show the todos. */
export const undoneMessage = (edits: readonly TodoEdit[]): string =>
  `Undone: ${named(edits)}`;

/** A list's change waits while an outline holds a draft the server would
 * refuse: saved later, that draft would put the old marker back. */
export function unsavedDraftMessage(title: CanonicalTitle): string {
  return `A block on ${title} has text that can't be saved.`
    + " Fix it, then try again.";
}

/** The text a new todo is stored as. It is due today when `due` is left out,
 * and undated when it is null. A line that is already a todo is kept. */
export function planAdd(
  line: string, due: IsoDate | null | undefined, today: IsoDate,
): string {
  const text = line.trim();
  if (due !== null) return newTodo(text, due ?? today);
  return todoOf(text) ? text : withTodoState(text, "TODO");
}

function whenDue(text: string, today: IsoDate): string {
  const due = todoOf(text)?.due ?? null;
  return due === null ? "" : `, due ${dueWords(due, today)}`;
}

export function addMessage(text: string, today: IsoDate): string {
  return `Added to ${TODO_PAGE}${whenDue(text, today)}: ${quoted(text)}`;
}

export const addUndoneMessage = (text: string): string =>
  `Undone: ${quoted(text)} is no longer on ${TODO_PAGE}`;

/** Has the whole text: once the server refuses a todo, this may be the only
 * place that still holds the words. */
export function addFailedMessage(
  text: string, today: IsoDate, error: unknown,
): string {
  const when = whenDue(text, today);
  return `"${withTodoState(text, null)}"${when}${when && ","} was not added: `
    + String(error);
}

export function addKeptMessage(text: string): string {
  return `${quoted(text)} has changed since it was added, so it stays.`;
}

/** The key that puts a new todo last without reading the page, so that a slow
 * network cannot hold up a todo. A line this device has not heard of comes
 * after it only when another device's clock was ahead. `siblings`, the lines
 * it holds, and `last`, the key it used before, count when a clock was ahead
 * or two adds share a moment. Never below FIRST_ORDER_IDX, the least the
 * server takes. */
export function nextAddKey(
  siblings: readonly { order_idx: OrderIdx }[], last: OrderIdx | null,
  nowMs: number,
): OrderIdx {
  let key = orderIdxFromClock(nowMs);
  const held = orderIdxAfterLast(siblings);
  if (held > key) key = held;
  return last !== null && key <= last ? orderIdxAfter(last) : key;
}

export function addOp(
  uid: BlockUid, text: string, orderIdx: OrderIdx,
): CreateOp {
  return { op: "create", uid, page_title: TODO_PAGE, parent_uid: null,
           order_idx: orderIdx, text };
}

/** Guarded by the block as it was added, so lines another device has put
 * under it since are kept. */
export function deleteAddedOp(uid: BlockUid, text: string): DeleteOp {
  return { op: "delete", uid, base_subtree_hash: subtreeHash([[uid, text]]) };
}
