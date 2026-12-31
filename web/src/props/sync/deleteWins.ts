// pattern: Functional Core
// Page deletes in the sync oracle. A batch is stale for a title when, by the
// renames and deletes past its seen_seq (pageEvents.ts), the title's page was
// renamed or deleted, and the server keeps a stale batch from making the page
// again. Two things follow here:
//   - the seen_seq a recorded body is replayed with: the replay's journal
//     need not number its rows as the faulted run's did, so a seen_seq is
//     moved to the same place among the renames and deletes, and the replay
//     follows the batch's titles by the same ones as the faulted run did;
//   - the "delete wins" invariant over the faulted run's final state.
import type { BatchId, BlockUid, CanonicalTitle, PageId } from "../../api/brands";
import { extractRefs } from "../../grammar/refs";
import { eventsAfter, firstAfter, follow, type PageEvent, pageEvents,
         standingAt } from "./pageEvents";
import type { DeleteRecord, RenameRecord } from "./serverControl";
import { record } from "./wire";

/** Past any journal: the server treats a seen_seq beyond its journal's head
 * as coming from a replaced database, stale for every recorded title. */
export const BEYOND_ANY_SEQ = Number.MAX_SAFE_INTEGER;

/** The seen_seq to replay `seen` with. `faulted` and `replayed` are the
 * journal seqs of the same renames and deletes, in commit order, in the
 * faulted run and so far in the replay. It maps to the replay's seq of the
 * last one whose faulted seq `seen` had reached (0 before any), so exactly
 * those after it are newer than it in both runs. Null when the replay has not
 * made that one.
 *
 * Its place among the batches since that one is lost. The server compares it
 * with a batch's place only where a device sends, letter for letter, a text
 * that a stale edit of another left (contracts/write-path.md § The walk, the
 * step that starts no earlier than the one before ended). */
export function replaySeenSeq(seen: number, faulted: readonly number[],
                              replayed: readonly number[],
                              faultedLatest: number): number | null {
  if (seen > faultedLatest) return BEYOND_ANY_SEQ;
  const passed = faulted.filter((at) => at <= seen).length;
  if (passed === 0) return 0;
  return replayed[passed - 1] ?? null;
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
  applied: readonly { batch_id: BatchId; applied_at: number }[];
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

/** Whether an op names `title` where it could make the page: its
 * page_title, or a link, tag or attribute in its text. */
const names = (op: Record<string, unknown>,
                canonicalTitle: CanonicalTitle): boolean =>
  op.page_title === canonicalTitle ||
  (typeof op.text === "string" && extractRefs(op.text).refs.some((r) => r.title === canonicalTitle));

/** Whether a batch with this seen_seq that names `title` can make its page,
 * by the events the server held then: no page had the title when the batch's
 * device synced and one has only borrowed it since, or nothing has happened to
 * it. One with no seen_seq is stale for nothing. */
const canMake = (title: CanonicalTitle, seen: number | undefined,
                 standing: readonly PageEvent[]): boolean =>
  seen === undefined ||
  ["same", "unnamed"].includes(follow(title, eventsAfter(standing, seen)).kind);

/** Delete wins, on the faulted run's final state: no block a page held
 * when it was deleted is alive, and a deleted title exists at quiescence
 * only when, after its last delete, a rename made it, or a batch that names
 * it could (canMake). */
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
  const lastDelete = new Map<CanonicalTitle, DeleteRecord>();
  for (const d of [...run.deletes].sort((a, b) => a.ord - b.ord)) lastDelete.set(d.title, d);
  const existing = new Set<CanonicalTitle>(run.snapshot.pages.map((p) => p.title));
  for (const [title, d] of lastDelete) {
    if (!existing.has(title)) continue;
    if (run.renames.some((r) => r.new_title === title && r.ord > d.ord)) continue;
    const stale: string[] = [];
    let made = false;
    for (let i = place(d); i < run.applied.length && !made; i++) {
      const { batch_id } = run.applied[i];
      const { seen, ops } = parse(run.committed.get(batch_id));
      if (!ops.some((op) => names(op, title))) continue;
      made = canMake(title, seen, standingAt(events, run.applied, i));
      if (!made) stale.push(`${batch_id} (seen_seq ${seen})`);
    }
    if (!made) {
      out.push(`${title} was ${where(d)} and exists at quiescence, but no rename made` +
               ` it since and no batch since named it without being stale for it` +
               (stale.length > 0 ? `; stale batches naming it: ${stale.join(", ")}` : ""));
    }
  }
  return out;
}

/** The applied batches that named a title after a delete of it that they had
 * not seen. */
function unseenNamers(run: Pick<DeleteWinsRun, "applied" | "committed" | "deletes">):
    { batch: BatchId; at: number; seen: number; title: CanonicalTitle }[] {
  const place = firstAfter(run.applied);
  return run.applied.flatMap(({ batch_id }, at) => {
    const { seen, ops } = parse(run.committed.get(batch_id));
    if (seen === undefined) return [];
    const titles = new Set(run.deletes
      .filter((d) => place(d) <= at && seen < d.seq && ops.some((op) => names(op, d.title)))
      .map((d) => d.title));
    return [...titles].map((title) => ({ batch: batch_id, at, seen, title }));
  });
}

/** The applied batches that named a title after its delete while stale for
 * it: the race the delete commands exist to draw, for the tally. */
export const staleNamers = (
  run: Pick<DeleteWinsRun, "applied" | "committed" | "deletes">,
): BatchId[] => [...new Set(unseenNamers(run).map((n) => n.batch))];

/** Those that could make the page all the same, for the tally: the page
 * deleted had the title only after the batch's device synced. */
export function lentNamers(
  run: Pick<DeleteWinsRun, "applied" | "committed" | "deletes" | "renames">,
): BatchId[] {
  const events = pageEvents(run.renames, run.deletes);
  return [...new Set(unseenNamers(run)
    .filter((n) => follow(n.title, eventsAfter(
      standingAt(events, run.applied, n.at), n.seen)).kind === "unnamed")
    .map((n) => n.batch))];
}
