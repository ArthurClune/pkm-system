// pattern: Functional Core
// Where batches put back go among the rows of the queue. A stored batch can
// follow one that was only in the page's memory, so the list the page kept,
// stored batches included, says where each missing one belongs.

import type { BatchId } from "../api/brands";
import type { PutBackBatch } from "./client";

export type Queued<Row> = { row: Row } | { batch: PutBackBatch };

/** The queue from the first batch that has no row onwards, in its new order;
 * empty when every batch has one. The rows ahead of it stay where they are.
 *
 * `batches` is in the order the edits were made. A missing one goes before
 * the row of the first batch after it that has one, else at the end. Of two
 * with one id, the first counts. */
export function queueFromFirstMissing<Row extends { batch_id: BatchId }>(
  rows: readonly Row[], batches: readonly PutBackBatch[],
): Queued<Row>[] {
  const placeOf = new Map<BatchId, number>();
  rows.forEach(({ batch_id }, at) => {
    if (!placeOf.has(batch_id)) placeOf.set(batch_id, at);
  });
  const missingBefore = new Map<number, PutBackBatch[]>();
  let next = rows.length;
  const firsts = batches.filter((batch, at) =>
    batches.findIndex((b) => b.batchId === batch.batchId) === at);
  for (const batch of firsts.reverse()) {
    const at = placeOf.get(batch.batchId);
    if (at !== undefined) next = at;
    else missingBefore.set(next, [batch, ...missingBefore.get(next) ?? []]);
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
