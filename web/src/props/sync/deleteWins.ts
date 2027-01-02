// pattern: Functional Core
// Page deletes in the sync oracle. A batch is stale for a title when, by the
// renames and deletes past its seen_seq (pageEvents.ts), the title's page was
// renamed or deleted, and the server keeps a stale batch from making the page
// again. Two things follow here:
//   - the seen_seq a recorded body is replayed with: the replay's journal
//     need not number its rows as the faulted run's did, so a seen_seq is
//     moved to the same place among the renames, deletes and batches, and the
//     replay reads the batch against the same ones as the faulted run did;
//   - the "delete wins" invariant over the faulted run's final state.
import type { BatchId, BlockUid, CanonicalTitle, PageId } from "../../api/brands";
import { extractRefs } from "../../grammar/refs";
import { canonicalTitleOf } from "../../test-helpers";
import { type BlockWrite, blockWrites, landings } from "./ownCopies";
import { asSynced, counting, type Fate, firstAfter, follow, type PageEvent, pageEvents,
         standingAt, type TextAge } from "./pageEvents";
import type { AppliedRecord, DeleteRecord, RenameRecord } from "./serverControl";
import { record } from "./wire";

/** Past any journal: the server treats a seen_seq beyond its journal's head
 * as coming from a replaced database, stale for every recorded title. */
export const BEYOND_ANY_SEQ = Number.MAX_SAFE_INTEGER;

/** The seen_seq to replay `seen` with. `faulted` and `replayed` are the same
 * journal marks (journalMarks) in the faulted run and so far in the replay.
 * It maps to the replay's mark for the last one `seen` had reached (0 before
 * any), so exactly those after it are newer than it in both runs. Null when
 * the replay has not made that one; of several at one seq the first counts,
 * since a batch that wrote no row leaves its head to batches still to come. */
export function replaySeenSeq(seen: number, faulted: readonly number[],
                              replayed: readonly number[],
                              faultedLatest: number): number | null {
  if (seen > faultedLatest) return BEYOND_ANY_SEQ;
  const next = faulted.findIndex((at) => at > seen);
  const reached = next === -1 ? faulted : faulted.slice(0, next);
  const last = reached.at(-1);
  return last === undefined ? 0 : replayed[reached.indexOf(last)] ?? null;
}

/** `body` with its seen_seq put through `map`: the same string when it
 * carries none, null when `map` has no answer. */
export function withSeenSeq(body: string,
                            map: (seen: number) => number | null): string | null {
  const parsed = record(JSON.parse(body), "ops body");
  if (typeof parsed.seen_seq !== "number") return body;
  const next = map(parsed.seen_seq);
  return next === null ? null : JSON.stringify({ ...parsed, seen_seq: next });
}

export interface DeleteWinsRun {
  /** applied_batches in commit order. */
  applied: readonly AppliedRecord[];
  committed: ReadonlyMap<BatchId, string>;
  renames: readonly RenameRecord[];
  deletes: readonly DeleteRecord[];
  snapshot: {
    pages: readonly { id: PageId; title: CanonicalTitle }[];
    blocks: readonly { uid: BlockUid; page_id: PageId }[];
  };
}

interface ParsedBody { seen?: number; ops: Record<string, unknown>[] }

const parse = (body: string | undefined): ParsedBody => {
  const parsed = record(JSON.parse(body ?? "{}"), "ops body");
  const ops: unknown[] = Array.isArray(parsed.ops) ? parsed.ops : [];
  return {
    ...(typeof parsed.seen_seq === "number" ? { seen: parsed.seen_seq } : {}),
    ops: ops.flatMap((op) => (op !== null && typeof op === "object" ? [record(op, "op")] : [])),
  };
};

/** The titles an op's text links: as a link, a tag or an attribute. */
const linked = (op: Record<string, unknown>): CanonicalTitle[] =>
  typeof op.text === "string" ? extractRefs(op.text).refs.map((r) => canonicalTitleOf(r.title)) : [];

/** Whether an op names `title`: as its page_title, or in its text. */
const names = (op: Record<string, unknown>,
                canonicalTitle: CanonicalTitle): boolean =>
  op.page_title === canonicalTitle || linked(op).includes(canonicalTitle);

/** A title that an applied batch sent, with the ages the server can have read
 * it at: one, unless the run does not tell. `open` where that is for a
 * ((ref)), and nearly any age is allowed. */
interface Sent { at: number; title: CanonicalTitle; ages: readonly TextAge[]; open?: true }

/** Every title that the applied batches sent. A page_title and the text of a
 * create or of an edit with no hash are as old as the batch's sync, and a
 * hashed edit's text as the steps of its block say (ownCopies.ts), whoever
 * wrote those. Two things the run does not tell, and a page that came back by
 * such an edit can go unseen:
 *   - whether a block that is gone by the end, and that no later page delete
 *     took, was there still. If not, the text was parked and is as old as the
 *     sync, so that age is allowed for too;
 *   - what became of a text with a ((ref)), since deleting what it points to
 *     rewrites the text in a way that is not followed here. Any age up to the
 *     sync is allowed for, from the first write of the block that has one on:
 *     a copy of the deleted text can bring links of its own into that write
 *     and into those made on it. The ones before it are as old as the block
 *     says. */
function sentTitles(run: DeleteWinsRun, events: readonly PageEvent[]): Sent[] {
  const place = firstAfter(run.applied);
  const alive = new Set(run.snapshot.blocks.map((b) => b.uid));
  const writes = new Map<BlockUid, BlockWrite[]>();
  for (const { batch_id } of run.applied) {
    for (const { uid, write } of blockWrites(batch_id, run.committed.get(batch_id) ?? "{}")) {
      writes.set(uid, [...writes.get(uid) ?? [], write]);
    }
  }
  const at = new Map(run.applied.map((r, i) => [r.batch_id, i]));
  const bounds = [0, ...events.map((e) => e.seq), Infinity];
  const anyAge = (seen: number | undefined): TextAge[] =>
    seen !== undefined
      ? [...bounds.filter((n) => n < seen), seen].map((since) => ({ since, until: Infinity, seen }))
      : bounds.flatMap((since) => bounds.filter((n) => n >= since)
        .map((until) => ({ since, until })));
  const ofTexts = [...writes].flatMap(([uid, all]) => {
    const firstRef = all.find((w) => extractRefs(w.text).block_refs.length > 0);
    const hadRef = (write: BlockWrite): boolean =>
      firstRef !== undefined && all.indexOf(write) >= all.indexOf(firstRef);
    const taken = run.deletes.filter((d) => d.uids.includes(uid)).map(place);
    return landings(all, events, run.applied).flatMap(({ write, age }) => {
      const row = at.get(write.batch) ?? 0;
      const there = alive.has(uid) || taken.some((after) => after > row);
      const open = write.base !== undefined && hadRef(write);
      const ages = open ? anyAge(write.seen)
        : write.base === undefined || there ? [age] : [age, asSynced(write.seen)];
      return linked({ text: write.text }).map((title): Sent =>
        ({ at: row, title, ages, ...(open ? { open } : {}) }));
    });
  });
  const ofPlaces = run.applied.flatMap(({ batch_id }, i) => {
    const { seen, ops } = parse(run.committed.get(batch_id));
    return ops.flatMap((op): Sent[] => typeof op.page_title === "string"
      ? [{ at: i, title: canonicalTitleOf(op.page_title), ages: [asSynced(seen)] }] : []);
  });
  return [...ofTexts, ...ofPlaces];
}

/** What can have become of a title sent, by the events the server held then. */
const fates = ({ title, ages }: Sent, standing: readonly PageEvent[]): Fate[] =>
  ages.map((age) => follow(title, counting(title, standing, age)));

/** Whether a batch that sent a title can make the page `title` by it: the
 * title sent is followed there, and no delete met on the way counts. */
const canMake = (title: CanonicalTitle, sent: Sent, standing: readonly PageEvent[]): boolean =>
  fates(sent, standing).some((fate) => fate.kind !== "gone" && fate.title === title);

/** Delete wins, on the faulted run's final state: no block a page held
 * when it was deleted is alive, and a deleted title exists at quiescence
 * only when, after its last delete, a rename made it, or a batch could
 * (canMake). */
export function deleteWins(run: DeleteWinsRun): string[] {
  const out: string[] = [];
  const titleOf = new Map(run.snapshot.pages.map((p) => [p.id, p.title]));
  const alive = new Map(run.snapshot.blocks.map((b) => [b.uid as string, b.page_id]));
  const where = (d: DeleteRecord): string =>
    `deleted at seq ${d.seq} after ${d.after_batch_id ?? "no batch"}`;
  for (const d of run.deletes) {
    for (const uid of d.uids) {
      const page = alive.get(uid);
      if (page !== undefined) {
        out.push(`block ${uid} was on ${d.title} when it was ${where(d)}, but is alive` +
                 ` on ${titleOf.get(page) ?? `?page ${page}`}`);
      }
    }
  }
  const place = firstAfter(run.applied);
  const events = pageEvents(run.renames, run.deletes);
  const sent = sentTitles(run, events);
  const lastDelete = new Map<CanonicalTitle, DeleteRecord>();
  for (const d of [...run.deletes].sort((a, b) => a.ord - b.ord)) lastDelete.set(d.title, d);
  const existing = new Set<CanonicalTitle>(run.snapshot.pages.map((p) => p.title));
  for (const [title, d] of lastDelete) {
    if (!existing.has(title)) continue;
    if (run.renames.some((r) => r.new_title === title && r.ord > d.ord)) continue;
    const since = sent.filter((t) => t.at >= place(d));
    if (since.some((t) => canMake(title, t, standingAt(events, run.applied, t.at)))) continue;
    const stale = [...new Set(since.filter((t) => t.title === title).map((t) => t.at))].map((i) => {
      const { batch_id } = run.applied[i];
      return `${batch_id} (seen_seq ${parse(run.committed.get(batch_id)).seen})`;
    });
    out.push(`${title} was ${where(d)} and exists at quiescence, but no rename made` +
             ` it since and no batch since sent a title that leads to it` +
             (stale.length > 0 ? `; stale batches naming it: ${stale.join(", ")}` : ""));
  }
  return out;
}

/** The applied batches that named a title after a delete of it that they had
 * not seen. */
function unseenNamers(run: Pick<DeleteWinsRun, "applied" | "committed" | "deletes">):
    { batch: BatchId; at: number; title: CanonicalTitle }[] {
  const place = firstAfter(run.applied);
  return run.applied.flatMap(({ batch_id }, at) => {
    const { seen, ops } = parse(run.committed.get(batch_id));
    if (seen === undefined) return [];
    const titles = new Set(run.deletes
      .filter((d) => place(d) <= at && seen < d.seq && ops.some((op) => names(op, d.title)))
      .map((d) => d.title));
    return [...titles].map((title) => ({ batch: batch_id, at, title }));
  });
}

/** The applied batches that named a title after its delete while stale for
 * it: the race the delete commands exist to draw, for the tally. */
export const staleNamers = (
  run: Pick<DeleteWinsRun, "applied" | "committed" | "deletes">,
): BatchId[] => [...new Set(unseenNamers(run).map((n) => n.batch))];

/** Those that could make the page all the same, for the tally: the page
 * deleted had the title only after the text that names it. */
export function lentNamers(run: DeleteWinsRun): BatchId[] {
  const events = pageEvents(run.renames, run.deletes);
  const sent = sentTitles(run, events);
  return [...new Set(unseenNamers(run)
    .filter((n) => sent.some((t) => t.at === n.at && t.title === n.title &&
      fates(t, standingAt(events, run.applied, n.at)).some((f) => f.kind === "unnamed")))
    .map((n) => n.batch))];
}

/** The batches with an edit that links a title and that a ((ref)) leaves open
 * in age, for the tally: what "delete wins" cannot judge. */
export const openAged = (run: DeleteWinsRun): BatchId[] =>
  [...new Set(sentTitles(run, pageEvents(run.renames, run.deletes))
    .flatMap((t) => (t.open ? [run.applied[t.at].batch_id] : [])))];
