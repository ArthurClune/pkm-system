// pattern: Imperative Shell
// Main-thread facade over the replica worker. All methods are thin typed
// RPC wrappers; the worker owns the database.

import { type Clock, wallClock } from "../clock";
import type { BatchId, SyncSeq } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { SkippedOp } from "../api/payloads";
import type { ApplyResult, Changes, Snapshot } from "./apply";
import type { LocalApiRequest, LocalApiResult } from "./localApi/router";
import { createRpcClient, type PortLike } from "./rpc";

/** Timeout budget for every recovery-adjacent worker RPC (prepareRecovery,
 * applySnapshot, commitRecovery, diagnostics): these can process a full local
 * database and share the same generous allowance. */
const RECOVERY_RPC_TIMEOUT_MS = 120_000;

/** How long the worker holds a recovery lease past its prepare or its last
 * renewal before it frees the gate for a client that stopped running. */
export const RECOVERY_LEASE_MS = 120_000;

/** A `pending_ops` row id (SQLite AUTOINCREMENT), web-only: it never
 * crosses the wire, and it is not stable across a reset or a file
 * replacement (AUTOINCREMENT restarts, see workerHandlers.ts
 * rebuildSchema). Distinct from `SyncSeq` and `BatchId` so none of the
 * three can swap at a call like `deleteBatch(id, batchId, ackedSeq)`.
 * Minted only at the SQLite row mappers in replica/queue.ts (toBatch,
 * poisonedBatches); on the RPC boundary it crosses by type, through
 * `ReplicaRpc` below -- `rpc.ts`'s `serveRpc` is the one place that still
 * takes a payload on trust out of `unknown` (structured clone carries the
 * runtime number, not the brand), and that trust covers the whole map. */
export type PendingRowId = number & { readonly __brand: "PendingRowId" };

export interface PendingBatch {
  id: PendingRowId;
  batch_id: BatchId;
  ops: BlockOp[];
  poisoned: boolean;
  /** The replica's sync cursor when the batch was enqueued; absent for a
   * batch built with no generation or carried from an older file. */
  seen_seq?: SyncSeq;
}

/** A replica's sync cursor, with the generation of the journal it counts
 * in. A cursor of another generation says nothing about this one. */
export interface SeenAt {
  cursor: SyncSeq;
  generation: string;
}

/** A batch an earlier page load made and did not get stored, on its way back
 * into the queue. `seen` is where that page load's replica was, null when it
 * was not known. `draft` marks one made of a draft, which is last in its list
 * whenever it was typed. */
export interface PutBackBatch {
  batchId: BatchId;
  ops: BlockOp[];
  seen: SeenAt | null;
  draft?: true;
}

/** Durable rejected-row details used to resume authoritative repair after a
 * reload. The worker reconstructs these from pending_ops, including rows
 * written by the pre-typed poison implementation. Same `id`/`batch_id`
 * naming as PendingBatch and AckedBatch (not `rowId`/`batchId`): the three
 * name the same pending_ops row/batch pair, and rejectDurableBatch
 * (sync/opQueue.ts) builds one of these directly from a PendingBatch. */
export interface PoisonedBatch {
  id: PendingRowId;
  batch_id: BatchId;
  ops: readonly BlockOp[];
  status: number;
  message: string;
}

export interface ReplicaInit {
  /** true => never bootstrapped; fetch a snapshot before serving reads */
  empty: boolean;
  cursor: SyncSeq;
  /** the journal `cursor` counts in; null when never bootstrapped */
  generation: string | null;
  /** stored schema_version differs from this build's: recovery required
   * (flush pendingBatches first — docs/architecture/sync-recovery.md
   * § runRecovery) */
  schemaMismatch: boolean;
  /** read BEFORE any teardown, per the epic guardrail */
  pendingBatches: PendingBatch[];
  /** the replica's stored plain-space title flag, mirrored on the main
   * thread (sync/titleCanonicalization.ts) */
  plainSpaceTitleCanonicalization: boolean;
}

export interface RecoveryLease {
  token: string;
  batches: readonly PendingBatch[];
}

/** A leased batch the server acknowledged during a recovery flush. `seq` is
 * the journal seq the ack named, or null for a stored ack that predates the
 * field. */
export interface AckedBatch {
  id: PendingRowId;
  batch_id: BatchId;
  seq: SyncSeq | null;
}

/** A pending row a sync payload named in its `applied_batches` (the server
 * already holds the batch), deleted in that payload's own transaction before
 * the replay. `seq` and `skipped` are the batch's stored ack's: the same
 * facts a drain ack would have carried. */
export interface DroppedBatch extends AckedBatch {
  skipped: readonly SkippedOp[];
}

/** A reset drops the queue, so it carries no acks. A rebase deletes the rows
 * its `acked` entries match (by id and batch id) before the snapshot's
 * replay, so the replica keeps what the server saved for them. */
export type RecoveryCommit =
  | { kind: "reset"; snapshot: Snapshot }
  | { kind: "rebase"; snapshot: Snapshot; acked: readonly AckedBatch[] };

/** What the replica can say about its own database, gathered before a
 * corruption rebuild drops the evidence. Every probe is
 * independent: a probe that throws contributes its error text, never a
 * rejection of the whole report. */
export interface ReplicaDiagnostics {
  sqliteVersion: string;
  /** `PRAGMA quick_check` rows (`["ok"]` when the b-trees are sound). */
  quickCheck: string[];
  /** FTS5 `integrity-check` per index: "ok" or the error it raised. */
  integrity: { blocks_fts: string; pages_fts: string };
  /** Content rows beside their FTS docsize shadow rows: a difference is the
   * index/content divergence FTS5 reports as SQLITE_CORRUPT_VTAB. */
  counts: { pages: number; blocks: number; pending_ops: number;
            pages_fts_docsize: number; blocks_fts_docsize: number };
  meta: { cursor: string | null; generation: string | null;
          schema_version: string | null };
}

export type { LocalApiRequest, LocalApiResult } from "./localApi/router";

/** What the worker did with a snapshot: applied it, or refused it untouched
 * because the pending set it was fetched against is no longer covered. */
export type SnapshotApplyResult =
  | { status: "applied" }
  | { status: "pending-changed" };

export interface Replica {
  /** Rejects with ReplicaUnusableError when the database cannot be opened;
   * the worker has latched that for the session. */
  init(): Promise<ReplicaInit>;
  /** Applies a snapshot fetched while `expectedPendingIds` were the pending
   * rows. Like `applyChanges`, the worker refuses it ("pending-changed",
   * database untouched) when the pending set is not covered: a snapshot the
   * server read before a since-acked batch committed lacks that batch, and
   * the ack deleted the row that would have replayed it. The default `[]`
   * suits a database with no pending rows. */
  applySnapshot(snap: Snapshot,
                expectedPendingIds?: readonly PendingRowId[]): Promise<SnapshotApplyResult>;
  applyChanges(feed: Changes,
               expectedPendingIds?: readonly PendingRowId[]): Promise<ApplyResult>;
  /** Persist + optimistically apply; returns pending count. The caller
   * ALWAYS mints batchId BEFORE this call: if the reply is lost after the row
   * was persisted, the copy the caller retains still shares the row's id, so
   * a duplicate delivery hits the server's replay dedup instead of a
   * create-collision 400. `ahead` names the last batch made before this one
   * that is not stored and has a copy on the device, if there is one: a later
   * page load's putBack then puts that one ahead of this. */
  enqueue(ops: BlockOp[], batchId: BatchId,
          ahead?: BatchId): Promise<{ pending: number; batchId: BatchId }>;
  /** Store the batches an earlier page load did not get stored, each where
   * it belongs, exactly as given. `batches` is everything that page load
   * kept, in the order it was made: one that has a row already is left as
   * it is and places the others, and one the server has acked since the last
   * head window is left out. Stored rows behind one of them get new
   * ids, so an id read before this call may match nothing after it. */
  putBack(batches: readonly PutBackBatch[]): Promise<{ pending: number }>;
  nextBatch(): Promise<PendingBatch | null>;
  /** All queued batches, oldest first (recovery flush reads). */
  pendingBatches(): Promise<PendingBatch[]>;
  /** Rejected durable rows, oldest first, for startup repair. */
  poisonedBatches(): Promise<PoisonedBatch[]>;
  /** Deletes the row only when both `id` and `batchId` match it: a reset or
   * a file replacement restarts row ids, and a delete queued behind one must
   * not remove the new batch that took the id.
   * `ackedSeq` is the journal seq the server's ack named for this batch's
   * commit, when known: it lets a pull whose pending snapshot still held the
   * batch apply a window that already carries it. Deletes that are not an
   * ack (a rebase settle, a poison discard) omit it. A rebase commit deletes
   * the rows its flush got acks for itself, and records their seqs the same
   * way. */
  deleteBatch(id: PendingRowId, batchId: BatchId,
              ackedSeq?: SyncSeq): Promise<{ pending: number }>;
  markPoisoned(id: PendingRowId, error: string, batchId: BatchId): Promise<{
    pending: number; matched: boolean;
  }>;
  pendingCount(): Promise<number>;
  /** Offline API shim: handled:false = route not shimmed (online-only). */
  localApi(req: LocalApiRequest): Promise<LocalApiResult>;
  /** FIFO barrier: earlier database work finishes and later work waits. */
  prepareRecovery(): Promise<RecoveryLease>;
  /** Final durable-row comparison and authoritative rebuild/rebase. */
  commitRecovery(token: string, input: RecoveryCommit): Promise<void>;
  /** Move the lease's deadline to `RECOVERY_LEASE_MS` from now, never
   * earlier than it was. Refused once the lease has expired or its commit
   * has begun. */
  renewRecovery(token: string): Promise<void>;
  /** Release a prepared lease without destructive work. */
  abortRecovery(token: string): Promise<void>;
  /** Read-only self-report for the corruption path; never rejects for a
   * broken index, only for a database that cannot be opened at all. */
  diagnostics(): Promise<ReplicaDiagnostics>;
  dispose(): Promise<void>;
}

/** The replica worker's whole RPC surface: one entry per method
 * `createReplica` calls and `buildHandlers` (workerHandlers.ts) implements,
 * naming the exact payload and result on both sides of the worker boundary.
 * Brands (`PendingRowId`, `BatchId`, `SyncSeq`) appear here exactly as the
 * `Replica` methods declare them, so they survive the RPC layer by type; the
 * worker never re-mints one from a raw number or string. `close` has no
 * `Replica` method of its own -- it is `dispose()`'s own teardown call, used
 * nowhere else. */
export type ReplicaRpc = {
  init: { payload: undefined; result: ReplicaInit };
  applySnapshot: {
    payload: { snapshot: Snapshot; expectedPendingIds: readonly PendingRowId[] };
    result: SnapshotApplyResult;
  };
  applyChanges: {
    payload: { feed: Changes; expectedPendingIds: readonly PendingRowId[] };
    result: ApplyResult;
  };
  enqueue: {
    payload: { ops: BlockOp[]; batchId: BatchId; ahead?: BatchId };
    result: { pending: number; batchId: BatchId };
  };
  putBack: {
    payload: { batches: readonly PutBackBatch[] };
    result: { pending: number };
  };
  nextBatch: { payload: undefined; result: PendingBatch | null };
  pendingBatches: { payload: undefined; result: PendingBatch[] };
  poisonedBatches: { payload: undefined; result: PoisonedBatch[] };
  deleteBatch: {
    payload: { id: PendingRowId; batchId: BatchId; ackedSeq?: SyncSeq };
    result: { pending: number };
  };
  markPoisoned: {
    payload: { id: PendingRowId; error: string; batchId: BatchId };
    result: { pending: number; matched: boolean };
  };
  pendingCount: { payload: undefined; result: number };
  localApi: { payload: LocalApiRequest; result: LocalApiResult };
  /** `createReplica` always sends a deadline; the handler reads a missing
   * payload as "no deadline", which tests that ignore expiry rely on. */
  prepareRecovery: {
    payload: { expiresAtMs: number } | undefined;
    result: RecoveryLease;
  };
  /** result: null; the client method discards it. */
  commitRecovery: {
    payload: { token: string; input: RecoveryCommit };
    result: null;
  };
  /** result: null; the client method discards it. */
  renewRecovery: { payload: { token: string; expiresAtMs: number }; result: null };
  /** result: null; the client method discards it. */
  abortRecovery: { payload: string; result: null };
  diagnostics: { payload: undefined; result: ReplicaDiagnostics };
  /** result: null; nothing reads it -- `dispose()` discards it directly. */
  close: { payload: undefined; result: null };
};

export interface ReplicaOptions {
  /** RECOVERY_LEASE_MS unless a harness shortens it, scaling the client's
   * renewal and stall bounds with it. */
  leaseMs?: number;
  /** What the lease's deadlines are set by. */
  clock?: Clock;
}

export function createReplica(port: PortLike, terminate?: () => void,
                              opts: ReplicaOptions = {}): Replica {
  const rpc = createRpcClient<ReplicaRpc>(port);
  const leaseMs = opts.leaseMs ?? RECOVERY_LEASE_MS;
  const clock = opts.clock ?? wallClock;
  let disposing: Promise<void> | null = null;
  return {
    init: () => rpc.call("init"),
    applySnapshot: (snapshot, expectedPendingIds = []) =>
      rpc.call("applySnapshot", { snapshot, expectedPendingIds },
               { timeoutMs: RECOVERY_RPC_TIMEOUT_MS }),
    applyChanges: (feed, expectedPendingIds = []) => rpc.call("applyChanges", {
      feed, expectedPendingIds,
    }),
    enqueue: (ops, batchId, ahead) => rpc.call(
      "enqueue", { ops, batchId, ...(ahead !== undefined ? { ahead } : {}) }),
    putBack: (batches) => rpc.call("putBack", { batches }),
    nextBatch: () => rpc.call("nextBatch"),
    pendingBatches: () => rpc.call("pendingBatches"),
    poisonedBatches: () => rpc.call("poisonedBatches"),
    deleteBatch: (id, batchId, ackedSeq) =>
      rpc.call("deleteBatch", { id, batchId, ackedSeq }),
    markPoisoned: (id, error, batchId) =>
      rpc.call("markPoisoned", { id, error, batchId }),
    pendingCount: () => rpc.call("pendingCount"),
    localApi: (req) => rpc.call("localApi", req),
    prepareRecovery: () => rpc.call(
      "prepareRecovery",
      { expiresAtMs: clock.now() + leaseMs },
      { timeoutMs: RECOVERY_RPC_TIMEOUT_MS }),
    commitRecovery: (token, input) => rpc.call(
      "commitRecovery", { token, input }, { timeoutMs: RECOVERY_RPC_TIMEOUT_MS },
    ).then(() => undefined),
    renewRecovery: (token) => rpc.call(
      "renewRecovery", { token, expiresAtMs: clock.now() + leaseMs },
    ).then(() => undefined),
    abortRecovery: (token) => rpc.call("abortRecovery", token).then(() => undefined),
    diagnostics: () =>
      rpc.call("diagnostics", undefined, { timeoutMs: RECOVERY_RPC_TIMEOUT_MS }),
    dispose: () => (disposing ??= (async () => {
      try {
        await rpc.call("close");
      } catch {
        // Worker failure/timeout still requires local teardown.
      } finally {
        rpc.dispose();
        terminate?.();
      }
    })()),
  };
}
