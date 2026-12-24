// pattern: Functional Core
// The list of todos every surface reads: the last `/api/todos` answer with
// the edits made since replayed over it. The provider runs the loads this
// state asks for and tells it of every batch. The rules are in
// docs/architecture/contracts/frontend.md § The todo feed.

import type { BlockUid, CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { todoOf } from "../grammar/todo";
import { titleReaderFor } from "../replica/titles";
import type { TodoEntry } from "./sections";

export type FeedEvent =
  /** This tab's own batch, as its queue accepts it. A `leftover` is one an
   * earlier page load made, told of later than it was made. */
  | { type: "local"; id: string; ops: readonly BlockOp[];
      title: CanonicalTitle | null; nowMs: number; leftover?: boolean }
  /** Another client's batch, which the server has already applied. */
  | { type: "remote"; ops: readonly BlockOp[]; nowMs: number }
  | { type: "delivered" | "dropped" | "stored"; id: string }
  /** A reload is needed. */
  | { type: "want" }
  | { type: "load-started"; load: number }
  | { type: "loaded"; load: number; entries: readonly TodoEntry[] }
  | { type: "load-failed"; load: number; message: string };

interface TextEdit {
  kind: "create" | "update_text";
  uid: BlockUid;
  text: string;
  isTodo: boolean;
  title: CanonicalTitle | null;
}
type Edit = { kind: "delete"; uid: BlockUid } | TextEdit;

interface Batch {
  /** Null for a remote batch, which nothing reports on again. */
  readonly id: string | null;
  readonly edits: readonly Edit[];
  /** Holds a delete or a move, whose effect on other todos only the server
   * knows. */
  readonly reshapes: boolean;
  readonly nowMs: number;
  /** An earlier page load made it. */
  readonly leftover: boolean;
  /** The server has it. */
  readonly settled: boolean;
  /** The load whose answer includes it. */
  readonly coveredBy: number | null;
}

export interface FeedState {
  readonly base: readonly TodoEntry[] | null;
  /** Settled batches, then this tab's undelivered ones, leftovers first, each
   * in order. */
  readonly pending: readonly Batch[];
  /** `pending` over `base`. */
  readonly entries: readonly TodoEntry[] | null;
  /** The live load; an answer to any other is stale. */
  readonly load: number | null;
  readonly wanted: boolean;
  /** The latest completed load's failure. */
  readonly error: string | null;
}

export const initialFeed: FeedState = {
  base: null, pending: [], entries: null, load: null, wanted: true,
  error: null,
};

/** Null until the first load lands. The same array while nothing changed. */
export function feedEntries(state: FeedState): readonly TodoEntry[] | null {
  return state.entries;
}

// The plain-space flag is not known here. A padded title shows as sent until
// the reload brings the stored one.
const readTitle = titleReaderFor(false);

function editOf(op: BlockOp, title: CanonicalTitle | null): Edit[] {
  if (op.op === "delete") return [{ kind: "delete", uid: op.uid }];
  if (op.op !== "create" && op.op !== "update_text") return [];
  return [{
    kind: op.op, uid: op.uid, text: op.text, isTodo: todoOf(op.text) !== null,
    title: op.page_title == null ? title : readTitle(op.page_title),
  }];
}

function batchOf(
  id: string | null, ops: readonly BlockOp[], title: CanonicalTitle | null,
  nowMs: number, leftover = false,
): Batch {
  return {
    id, nowMs, leftover, settled: false, coveredBy: null,
    edits: ops.flatMap((op) => editOf(op, title)),
    reshapes: ops.some((op) => op.op === "delete" || op.op === "move"),
  };
}

/** `entry` last on its page, a page not listed yet going in title order. */
function insert(entries: TodoEntry[], entry: TodoEntry): void {
  const last = entries.map((e) => e.page_title).lastIndexOf(entry.page_title);
  const next = last >= 0 ? last + 1
    : entries.findIndex((e) => e.page_title > entry.page_title);
  entries.splice(next < 0 ? entries.length : next, 0, entry);
}

const makesTodo = (edit: Edit): edit is TextEdit =>
  edit.kind !== "delete" && edit.isTodo;

function applyEdit(entries: TodoEntry[], edit: Edit, nowMs: number): void {
  if (edit.kind !== "delete") {
    entries.forEach((e, i) => {
      if (e.section?.uid !== edit.uid) return;
      entries[i] = { ...e, section: { uid: edit.uid, text: edit.text } };
    });
  }
  const at = entries.findIndex((e) => e.uid === edit.uid);
  if (!makesTodo(edit)) {
    if (at >= 0) entries.splice(at, 1);
  } else if (at >= 0) {
    entries[at] = { ...entries[at], text: edit.text, updated_at: nowMs };
  } else if (edit.title !== null) {
    insert(entries, {
      uid: edit.uid, text: edit.text, page_title: edit.title,
      created_at: edit.kind === "create" ? nowMs : null, updated_at: nowMs,
    });
  }
}

const sameEntry = (a: TodoEntry, b: TodoEntry): boolean =>
  a.uid === b.uid && a.text === b.text && a.page_title === b.page_title
  && a.created_at === b.created_at && a.updated_at === b.updated_at
  && a.parent === b.parent && a.section?.uid === b.section?.uid
  && a.section?.text === b.section?.text;

/** `batches` over `from`, as `shown` itself when that is what they give. */
function replay(
  from: readonly TodoEntry[] | null, batches: readonly Batch[],
  shown: readonly TodoEntry[] | null,
): readonly TodoEntry[] | null {
  if (from === null) return null;
  const next = [...from];
  for (const batch of batches) {
    for (const edit of batch.edits) applyEdit(next, edit, batch.nowMs);
  }
  const unchanged = shown?.length === next.length
    && next.every((e, i) => sameEntry(e, shown[i]));
  return unchanged ? shown : next;
}

const withPending = (
  state: FeedState, pending: readonly Batch[],
): FeedState => ({
  ...state, pending, entries: replay(state.base, pending, state.entries),
});

const wanting = (state: FeedState): FeedState =>
  state.wanted ? state : { ...state, wanted: true };

const editedUids = (batch: Batch): ReadonlySet<BlockUid> =>
  new Set(batch.edits.map((e) => e.uid));

/** Whether `batch` only typed plain text into blocks that neither the last
 * answer nor any pending edit makes a todo, and that no todo in that answer
 * is under. Once the server has such a batch it can go without a reload. */
function isQuiet(state: FeedState, batch: Batch): boolean {
  if (batch.reshapes || batch.edits.some(makesTodo)) return false;
  const typed = editedUids(batch);
  return !(state.base ?? []).some((e) =>
    typed.has(e.uid) || (e.section && typed.has(e.section.uid)))
    && !state.pending.some((other) => other.edits.some((e) =>
      makesTodo(e) && typed.has(e.uid)));
}

/** The server has `batch`, which `state` no longer holds. */
function settle(state: FeedState, batch: Batch): FeedState {
  const quiet = isQuiet(state, batch);
  // The answer in flight may list a block this typed over, so a quiet batch
  // stays until that lands.
  if (quiet && state.load === null) return state;
  const pending = [
    ...state.pending.filter((b) => b.settled),
    { ...batch, settled: true },
    ...state.pending.filter((b) => !b.settled),
  ];
  return { ...withPending(state, pending), wanted: state.wanted || !quiet };
}

/** An edit with no title takes the page its block is listed on, so it keeps
 * its place if what lists the block now goes. */
function onListedPages(
  batch: Batch, listed: readonly TodoEntry[] | null,
): Batch {
  const pageOf = (uid: BlockUid): CanonicalTitle | null =>
    listed?.find((e) => e.uid === uid)?.page_title ?? null;
  return { ...batch, edits: batch.edits.map((e) =>
    e.kind === "delete" || e.title !== null ? e
      : { ...e, title: pageOf(e.uid) }) };
}

/** The undelivered batches once the server has `batch`. It takes them in
 * order, but a delivery can be reported late, so what the earlier ones did to
 * the blocks of `batch` is out of date. */
function supersede(pending: readonly Batch[], batch: Batch): Batch[] {
  const newer = editedUids(batch);
  const at = pending.indexOf(batch);
  return pending.filter((b) => b !== batch).map((b, i) =>
    b.settled || i >= at ? b
      : { ...b, edits: b.edits.filter((e) => !newer.has(e.uid)) });
}

function acceptLocal(
  state: FeedState, event: Extract<FeedEvent, { type: "local" }>,
): FeedState {
  const batch = onListedPages(
    batchOf(event.id, event.ops, event.title, event.nowMs, event.leftover),
    state.entries);
  // A plain edit is kept even when it changes nothing: another device can
  // make its block a todo before the server has this one.
  const kept = batch.reshapes
    || batch.edits.some((e) => e.kind === "update_text" || makesTodo(e));
  if (!kept) return state;
  // The server takes a leftover before anything made in this page load, which
  // may have been told of first.
  const newer = batch.leftover
    ? state.pending.filter((b) => !b.settled && !b.leftover) : [];
  const pending =
    [...state.pending.filter((b) => !newer.includes(b)), batch, ...newer];
  const entries = newer.length === 0
    ? replay(state.entries, [batch], state.entries)
    : replay(state.base, pending, state.entries);
  const unplaced = batch.edits.some((e) =>
    e.kind === "update_text" && e.isTodo && e.title === null
    && !entries?.some((listed) => listed.uid === e.uid));
  return { ...state, pending, entries,
           wanted: state.wanted || unplaced };
}

function land(
  state: FeedState, load: number, answer: readonly TodoEntry[],
): FeedState {
  const rest = state.pending.filter((b) => b.coveredBy !== load);
  const landed: FeedState =
    { ...state, base: answer, pending: rest, load: null, error: null };
  const pending = rest.filter((b) => !b.settled || !isQuiet(landed, b));
  return { ...withPending(landed, pending),
           wanted: state.wanted || pending.some((b) => b.settled) };
}

export function stepFeed(state: FeedState, event: FeedEvent): FeedState {
  switch (event.type) {
    case "local":
      return acceptLocal(state, event);
    case "remote": {
      const batch = batchOf(null, event.ops, null, event.nowMs);
      return batch.reshapes || batch.edits.length > 0
        ? settle(state, batch) : state;
    }
    case "want":
      return wanting(state);
    case "load-started":
      return {
        ...state, load: event.load, wanted: false,
        pending: state.pending.map((b) =>
          b.settled ? { ...b, coveredBy: event.load } : b),
      };
    case "loaded":
      return state.load === event.load
        ? land(state, event.load, event.entries) : state;
    case "load-failed":
      return state.load === event.load
        ? { ...state, load: null, wanted: true, error: event.message } : state;
  }
  const batch = state.pending.find((b) => !b.settled && b.id === event.id);
  if (batch === undefined) return state;
  if (event.type === "stored") {
    return batch.reshapes ? wanting(state) : state;
  }
  if (event.type === "delivered") {
    return settle({ ...state, pending: supersede(state.pending, batch) }, batch);
  }
  const others = state.pending.filter((b) => b !== batch);
  return { ...withPending(state, others), wanted: true };
}
