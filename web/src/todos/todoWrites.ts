// pattern: Functional Core
// What a change to a todo made outside its outline writes, undoes and says.
// Every edit is made from the block's live text, which the caller finds, and
// touches only the marker.

import type { BlockUid, CanonicalTitle, IsoDate } from "../api/brands";
import type { UpdateTextOp } from "../api/ops";
import { quoteContent } from "../components/blockPresentation";
import { dueLabel } from "../components/dueLabel";
import { addDays } from "../grammar/isoDate";
import { todoOf, toggleTodo, withDue, withTodoState } from "../grammar/todo";
import { topicOf, topicValue, withTopic } from "../grammar/todoTopic";
import { sha256Hex } from "../replica/sha256";
import { titleReaderFor } from "../replica/titles";

/** The page the CLI and MCP tools keep todos on when no page is named. Being
 * there says nothing of a todo: it gives no topic, and no row names it. */
export const TODO_PAGE = titleReaderFor(false)("TODO");

export type TodoChange =
  | { kind: "toggle" }
  /** With `dueBefore`, only for a todo still open and due before that day. */
  | { kind: "due"; due: IsoDate | null; dueBefore?: IsoDate }
  /** The todo's own topic. Without one it has the topic its place gives. */
  | { kind: "topic"; topic: string | null };

export interface TodoEdit {
  uid: BlockUid;
  title: CanonicalTitle;
  before: string;
  after: string;
}

function changed(live: string, change: TodoChange): string | null {
  switch (change.kind) {
    case "toggle": return toggleTodo(live);
    case "due": return withDue(live, change.due);
    case "topic": return withTopic(live, change.topic);
  }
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
  const after = changed(live, change);
  return after === null || after === live
    ? null : { uid, title, before: live, after };
}

export function editOps(edits: readonly TodoEdit[]): UpdateTextOp[] {
  return edits.map(({ uid, title, before, after }) => ({
    op: "update_text", uid, text: after,
    base_text_hash: sha256Hex(before), page_title: title,
  }));
}

/** `live` with the status, date and topic `edit` changed put back, each only
 * while it is still what `edit` made it. */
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
  const topic = topicOf(edit.before);
  const madeTopic = topicOf(edit.after);
  if (topic !== madeTopic && topicOf(live) === madeTopic) {
    text = withTopic(text, topic);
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

/** The topic as the marker holds it. */
const storedTopic = (topic: string | null): string | null =>
  topic === null ? null : topicValue(topic);

function manyMessage(
  many: string, change: TodoChange, today: IsoDate,
): string {
  switch (change.kind) {
    case "toggle": return `${many} changed`;
    case "due":
      return change.due === null ? `${many} with no date`
        : `${many} due ${dueWords(change.due, today)}`;
    case "topic": {
      const topic = storedTopic(change.topic);
      return topic === null ? `${many} with no topic of their own`
        : `${many}, topic ${topic}`;
    }
  }
}

function oneMessage(
  after: string, change: TodoChange, today: IsoDate,
): string {
  switch (change.kind) {
    case "toggle":
      return todoOf(after)?.state === "DONE" ? "Done" : "Reopened";
    case "due":
      return change.due === null ? "No date"
        : `Due ${dueWords(change.due, today)}`;
    case "topic": {
      const topic = storedTopic(change.topic);
      return topic === null ? "No topic of its own" : `Topic ${topic}`;
    }
  }
}

export function changeMessage(
  edits: readonly TodoEdit[], change: TodoChange, today: IsoDate,
): string {
  if (edits.length !== 1) {
    return manyMessage(`${edits.length} todos`, change, today);
  }
  const { after } = edits[0];
  return `${oneMessage(after, change, today)}: ${quoted(after)}`;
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
