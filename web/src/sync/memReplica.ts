// Test fakes (coverage-excluded like src/test-helpers.ts): an in-memory Replica
// mirroring queue.ts semantics, and the queue replicaSync is given when a test
// is not about one. Not shipped — imported only by tests.
import type { BatchId } from "../api/brands";
import type { PendingBatch, PutBackBatch, Replica } from "../replica/client";
import { queueFromFirstMissing } from "../replica/putBackOrder";
import { seqOf, pendingRowIdOf } from "../test-helpers";
import type { ReplicaSyncDeps } from "./replicaSync";

/** A queue that holds nothing and has nothing to settle, but for `over`. */
export const idleQueue = (
  over: Partial<ReplicaSyncDeps["queue"]> = {},
): ReplicaSyncDeps["queue"] => ({
  pause: () => undefined,
  resume: () => undefined,
  holds: () => false,
  onRelease: () => () => undefined,
  deliverLeased: () => Promise.reject(new Error("this test's queue posts nothing")),
  settleCommitted: () => undefined,
  settleDiscarded: () => undefined,
  ...over,
});

const GENERATION = "gen-1";

/** Puts `batches` where they belong among `rows`, in place. */
export function putBackInto(
  rows: PendingBatch[], batches: readonly PutBackBatch[],
  follows: ReadonlyMap<BatchId, BatchId>, nextId: () => PendingBatch["id"],
): void {
  const tail = queueFromFirstMissing(rows, batches, follows);
  const moved = tail.filter((next) => "row" in next).length;
  rows.splice(rows.length - moved, moved, ...tail.map((next) => {
    const { batch_id, ops, poisoned, seen_seq } = "row" in next ? next.row : {
      batch_id: next.batch.batchId, ops: next.batch.ops, poisoned: false,
      seen_seq: next.batch.seen?.generation === GENERATION
        ? next.batch.seen.cursor : undefined,
    };
    return { id: nextId(), batch_id, ops, poisoned,
             ...(seen_seq !== undefined ? { seen_seq } : {}) };
  }));
}

/** In-memory replica queue mirroring queue.ts semantics. `enqueued` records
 * batch ids in enqueue order: the ids are caller-minted now, so assertions
 * read them back instead of pinning literals. */
export function memReplica(over: Partial<Replica> = {}): Replica & {
  rows: PendingBatch[]; enqueued: BatchId[];
} {
  const rows: PendingBatch[] = [];
  const enqueued: BatchId[] = [];
  let nextId = 1;
  // What replayLog's ackedInLog finds: a row deleted unpoisoned, until a
  // window at the journal's head or a snapshot.
  const acked = new Set<BatchId>();
  const follows = new Map<BatchId, BatchId>();
  const pending = () => rows.filter((r) => !r.poisoned).length;
  const replica: Replica & { rows: PendingBatch[]; enqueued: BatchId[] } = {
    rows,
    enqueued,
    init: async () => ({ empty: false, cursor: seqOf(0), generation: GENERATION,
                         schemaMismatch: false, pendingBatches: [],
                         plainSpaceTitleCanonicalization: false }),
    applySnapshot: async () => {
      acked.clear();
      return { status: "applied" };
    },
    applyChanges: async (feed) => {
      if (feed.next_since >= feed.latest_seq) acked.clear();
      return { status: "applied", cursor: seqOf(0) };
    },
    enqueue: async (ops, batchId, ahead) => {
      if (ops.length > 0) {
        if (ahead !== undefined) follows.set(batchId, ahead);
        enqueued.push(batchId);
        rows.push({ id: pendingRowIdOf(nextId), batch_id: batchId, ops, poisoned: false });
        nextId += 1;
      }
      return { pending: pending(), batchId };
    },
    putBack: async (batches) => {
      putBackInto(rows, batches.filter((b) => !acked.has(b.batchId)),
                  follows, () => pendingRowIdOf(nextId++));
      return { pending: pending() };
    },
    nextBatch: async () => rows.find((r) => !r.poisoned) ?? null,
    pendingBatches: async () => [...rows],
    poisonedBatches: async () => [],
    deleteBatch: async (id, batchId) => {
      const index = rows.findIndex((r) => r.id === id && r.batch_id === batchId);
      if (index !== -1) {
        const [gone] = rows.splice(index, 1);
        if (!gone.poisoned) acked.add(batchId);
      }
      return { pending: pending() };
    },
    markPoisoned: async (id, _error, batchId) => {
      const row = rows.find((r) => r.id === id && r.batch_id === batchId);
      if (row) row.poisoned = true;
      return { pending: pending(), matched: row !== undefined };
    },
    pendingCount: async () => pending(),
    localApi: async () => ({ handled: false as const }),
    prepareRecovery: async () => ({ token: "lease-1", batches: [...rows] }),
    commitRecovery: async () => { acked.clear(); },
    renewRecovery: async () => undefined,
    abortRecovery: async () => undefined,
    diagnostics: async () => ({
      sqliteVersion: "mem", quickCheck: ["ok"],
      integrity: { blocks_fts: "ok", pages_fts: "ok" },
      counts: { pages: 0, blocks: 0, pending_ops: pending(),
                pages_fts_docsize: 0, blocks_fts_docsize: 0 },
      meta: { cursor: "0", generation: null, schema_version: null },
    }),
    dispose: async () => undefined,
  };
  return Object.assign(replica, over);
}
