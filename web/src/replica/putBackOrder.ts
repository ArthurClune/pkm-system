// pattern: Functional Core
// Where batches put back go among the rows of the queue. A stored batch can
// follow one that was only in the page's memory. Where each missing one belongs
// is said by the list the page kept, stored batches included, and by the
// replica's record of the rows stored behind one that was not.

import type { BatchId } from "../api/brands";
import type { PutBackBatch } from "./client";

export type Queued<Row> = { row: Row } | { batch: PutBackBatch };

/** The queue from the first batch that has no row onwards, in its new order;
 * empty when every batch has one. The rows ahead of it stay where they are.
 *
 * `batches` is in the order the edits were made, drafts last, and `follows`
 * names for a row the batch it was stored behind. A missing one goes before the
 * first row known to come after it: that of a later batch, or one stored behind
 * it or behind a later batch. With none it goes at the end. A draft's row says
 * nothing of the others: it came from another put-back, and nothing tells which
 * was made first. One of `acked` is not stored again, though a row stored
 * behind it still places those before it. Of two batches with one id, the first
 * counts. */
export function queueFromFirstMissing<Row extends { batch_id: BatchId }>(
  rows: readonly Row[], batches: readonly PutBackBatch[],
  follows: ReadonlyMap<string, string>, acked: ReadonlySet<BatchId>,
): Queued<Row>[] {
  const placeOf = new Map<BatchId, number>();
  const firstBehind = new Map<string, number>();
  rows.forEach(({ batch_id }, at) => {
    if (!placeOf.has(batch_id)) placeOf.set(batch_id, at);
    const ahead = follows.get(batch_id);
    if (ahead !== undefined && !firstBehind.has(ahead)) firstBehind.set(ahead, at);
  });
  const missingBefore = new Map<number, PutBackBatch[]>();
  let next = rows.length;
  const firsts = batches.filter((batch, at) =>
    batches.findIndex((b) => b.batchId === batch.batchId) === at);
  for (const batch of firsts.reverse()) {
    const at = placeOf.get(batch.batchId);
    if (at !== undefined && batch.draft) continue;
    next = Math.min(next, at ?? next, firstBehind.get(batch.batchId) ?? next);
    if (at !== undefined || acked.has(batch.batchId)) continue;
    missingBefore.set(next, [batch, ...missingBefore.get(next) ?? []]);
  }
  if (missingBefore.size === 0) return [];
  const first = Math.min(...missingBefore.keys());
  const added = (at: number): Queued<Row>[] =>
    (missingBefore.get(at) ?? []).map((batch) => ({ batch }));
  return [
    ...rows.slice(first).flatMap((row, i) => [...added(first + i), { row }]),
    ...added(rows.length),
  ];
}
