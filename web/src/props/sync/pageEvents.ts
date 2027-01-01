// pattern: Functional Core
// Page renames and deletes as the server reads a batch against them
// (contracts/write-path.md § Stale batches): together they are the events,
// and those after the batch's seen_seq say where a title went. No suite draws
// a merge, so a rename always gives its page a title that no page had.
import type { BatchId, CanonicalTitle, SyncSeq } from "../../api/brands";
import type { DeleteRecord, RenameRecord } from "./serverControl";

/** The server forgets a rename, a page delete, or what either did to a
 * block's text, this long after it was made (BLOCK_REWRITE_RETENTION_MS).
 * Only a later rename forgets renames, and only a later page delete deletes;
 * either forgets what was done to a text. */
export const RECORD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A rename of the page `old` to `to`, or its delete when `to` is null. */
export interface PageEvent {
  seq: SyncSeq;
  ord: number;
  at: number;
  after_batch_id: BatchId | null;
  old: CanonicalTitle;
  to: CanonicalTitle | null;
}

/** Both logs as events, in commit order. */
export function pageEvents(renames: readonly RenameRecord[],
                           deletes: readonly DeleteRecord[]): PageEvent[] {
  const shared = ({ seq, ord, at, after_batch_id }: RenameRecord | DeleteRecord) =>
    ({ seq, ord, at, after_batch_id });
  return [
    ...renames.map((r) => ({ ...shared(r), old: r.old_title, to: r.new_title })),
    ...deletes.map((d) => ({ ...shared(d), old: d.title, to: null })),
  ].sort((a, b) => a.ord - b.ord);
}

/** The places in the journal that the server compares a seen_seq with, in
 * commit order: each event's seq, and the head each batch began at, which is
 * the place of what its stale edits left (contracts/write-path.md § The
 * walk). */
export function journalMarks(applied: readonly { batch_id: BatchId; head: SyncSeq }[],
                             renames: readonly RenameRecord[],
                             deletes: readonly DeleteRecord[]): SyncSeq[] {
  const events = pageEvents(renames, deletes);
  const seqsAfter = (batch: BatchId | null): SyncSeq[] =>
    events.filter((e) => e.after_batch_id === batch).map((e) => e.seq);
  return [...seqsAfter(null),
          ...applied.flatMap((b) => [b.head, ...seqsAfter(b.batch_id)])];
}

export const eventsAfter = (events: readonly PageEvent[], seen: number): PageEvent[] =>
  events.filter((e) => e.seq > seen);

/** The place in `applied` of the first batch that came after the event. One
 * after a batch that never applied is serial replay's finding; here it counts
 * as ahead of every batch. */
export function firstAfter(applied: readonly { batch_id: BatchId }[]):
    (e: { after_batch_id: BatchId | null }) => number {
  const index = new Map(applied.map((r, i) => [r.batch_id, i]));
  return (e) => e.after_batch_id === null ? 0 : (index.get(e.after_batch_id) ?? -1) + 1;
}

/** The events the server still held when it applied `applied[i]`. */
export function standingAt(events: readonly PageEvent[],
                           applied: readonly { batch_id: BatchId }[],
                           i: number): PageEvent[] {
  const place = firstAfter(applied);
  const ahead = events.filter((e) => place(e) <= i);
  return ahead.filter((e) => !ahead.some((later) =>
    later.ord > e.ord && (later.to === null) === (e.to === null) &&
    later.at > e.at + RECORD_RETENTION_MS));
}

/** What became of a title (contracts/write-path.md § Where a title went), and
 * the events that moved or removed it. */
export interface Fate {
  kind: "same" | "moved" | "gone" | "unnamed";
  title: CanonicalTitle;
  seqs: readonly SyncSeq[];
}

/** Where `title` went by `events`, the ones that count, in order. */
export function follow(title: CanonicalTitle, events: readonly PageEvent[]): Fate {
  let at = title;
  const seqs: SyncSeq[] = [];
  for (const e of events) {
    if (seqs.length === 0 && e.to === title) return { kind: "unnamed", title, seqs };
    if (e.old !== at) continue;
    seqs.push(e.seq);
    if (e.to === null) return { kind: "gone", title: at, seqs };
    at = e.to;
  }
  return { kind: seqs.length > 0 ? "moved" : "same", title: at, seqs };
}

/** Whether two readings of one title end at one page. Two pages can both be
 * gone under one name, but not by one delete. */
export const samePage = (a: Fate, b: Fate): boolean =>
  a.kind === "gone" || b.kind === "gone"
    ? a.seqs.at(-1) === b.seqs.at(-1)
    : (a.kind === "unnamed") === (b.kind === "unnamed") && a.title === b.title;

/** How old a sent text is: the events after `since`, up to `until`, count for
 * its titles. `seen` is its batch's seen_seq. */
export interface TextAge { since: number; until: number; seen?: number }

/** A text no step says the age of (contracts/write-path.md § How old a text
 * is): as its sync, or as sent where there was none. */
export const asSynced = (seen: number | undefined): TextAge =>
  seen === undefined ? { since: 0, until: 0 } : { since: seen, until: Infinity, seen };

/** Whether `title` named no page at the text's age and was taken by one since,
 * so that it is read as of the sync. */
export const readAgain = (title: CanonicalTitle, events: readonly PageEvent[],
                          { since, until, seen }: TextAge): boolean =>
  seen !== undefined && since < seen &&
  follow(title, eventsAfter(events, since).filter((e) => e.seq <= until)).kind === "unnamed";

/** Those of `events` that count for `title` in a text of this age. */
export const counting = (title: CanonicalTitle, events: readonly PageEvent[],
                         age: TextAge): PageEvent[] =>
  eventsAfter(events, readAgain(title, events, age) ? age.seen ?? 0 : age.since)
    .filter((e) => e.seq <= age.until);
