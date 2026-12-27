// pattern: Imperative Shell
// The worker's RPC handler map, built over an injected database opener so
// the whole surface is testable without a real Worker or OPFS.

import type { BatchId, SyncSeq } from "../api/brands";
import { type Clock, wallClock } from "../clock";
import { INITIAL_SEQ, parseSyncSeq } from "../ids";
import { newBatchId as freshBatchId } from "../uid";
import type { Snapshot } from "./apply";
import { applyChanges, applySnapshot, takeOffRefused } from "./apply";
import { splitAckedRows } from "./ackedRows";
import { mergeCarriedRows } from "./carryMerge";
import type { CarryStore } from "./carryStore";
import type {
  AckedBatch, DroppedBatch, PendingBatch, PendingRowId, ReplicaDiagnostics,
  ReplicaRpc,
} from "./client";
import { CLIENT_DDL, SCHEMA_VERSION, installSchema } from "./clientSchema";
import { catalogNames, type ReplicaDb, quickCheck, sqliteVersion } from "./db";
import { isCorruptionMessage, isUnreadableFileMessage,
         ReplicaUnusableError } from "./errors";
import { getMeta, plainSpaceTitleCanonicalizationActive } from "./meta";
import { handleLocalApi } from "./localApi/router";
import { pendingSetStillCovered } from "./pendingGuard";
import { allBatches, deleteBatch, type DurablePendingRow, enqueueBatch,
         importPendingRows, markPoisoned, nextBatch, pendingCount,
         poisonedBatches, readPendingRows } from "./queue";
import { createRecoveryGate, INVALID_TOKEN } from "./recoveryGate";
import type { RpcHandlers } from "./rpc";

/** A renewal, commit or abort for a lease that expired before it arrived. */
export const LEASE_EXPIRED = "the download paused too long to finish the repair";

export interface WorkerDeps {
  openDb(): Promise<ReplicaDb>;
  /** Close the active database resource before the worker is terminated. */
  closeDb?(): Promise<void> | void;
  /** Close the database and delete its file (and any rollback journal), so
   * the next openDb() creates an empty one. The escape from damage a logical
   * rebuild cannot get past, and from a file that cannot take a leftover
   * carry's rows. */
  discardDbFile?(): Promise<void> | void;
  /** Where a rebase commits the queue before a file replacement unlinks the
   * old file. Without one, a rebase never replaces the file. */
  carry?: CarryStore;
  /** Injectable for tests; the worker uses Date.now, uid.ts's
   * newBatchId and crypto.randomUUID (recovery tokens).
   * nowMs and clockMs both default to Date.now and are two names for the
   * same wall clock, kept distinct because they measure different things:
   * nowMs is the data-stamp clock (what gets written as updated_at/inserted
   * timestamps via applySnapshotToDb/enqueueBatch/applyChanges — see its
   * call sites below), clockMs is the deadline clock (what prepareRecovery
   * compares against the caller-supplied expiresAtMs). Tests inject them
   * independently so a fake data clock doesn't also have to fake recovery
   * deadlines, and vice versa. */
  nowMs?: () => number;
  clockMs?: () => number;
  /** The timer of the clock that clockMs reads. */
  after?: Clock["after"];
  newBatchId?: () => BatchId;
  newRecoveryToken?: () => string;
  /** Returns the pending rows the snapshot named as applied and deleted
   * (apply.ts applySnapshot); a stand-in that returns nothing dropped none. */
  applySnapshot?: (db: ReplicaDb, snapshot: Snapshot,
                   nowMs: number) => readonly DroppedBatch[] | void;
}

const tableExists = (db: ReplicaDb, name: string): boolean =>
  db.select("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name=?", ["n"],
            [name]).length > 0;

function readPendingBatches(db: ReplicaDb): PendingBatch[] {
  // Guardrail: runs BEFORE any teardown decision, and reads only the
  // migration-stable columns so a newer client can always extract wire-format
  // JSON from an older database.
  if (!tableExists(db, "pending_ops")) return [];
  const batches = allBatches(db);
  // The cursor is read separately and only when its table exists: an older
  // file flushes without it.
  if (!tableExists(db, "pending_seen")) return batches;
  const seen = new Map(db.select(
    "SELECT batch_id, seen_seq FROM pending_seen", ["batch_id", "seen_seq"],
  ).map((r) => [r.batch_id, r.seen_seq]));
  return batches.map((b) => seen.has(b.batch_id)
    ? { ...b, seen_seq: seen.get(b.batch_id) } : b);
}

/** An older file gets the client tables it lacks, so a queue handler that
 * runs before init() never meets a missing table. schema_version stays
 * stale, so init() still runs the reset that rebuilds them from CLIENT_DDL. */
const ensureClientTables = (d: ReplicaDb, ensured: WeakSet<ReplicaDb>): void => {
  // Once per handle a worker has opened: a replaced file is a new handle,
  // and a handle without sync_client_meta is never memoised, so a file that
  // is still to be built is re-checked.
  if (ensured.has(d)) return;
  if (!tableExists(d, "sync_client_meta")) return;
  if (!tableExists(d, "replay_log") || !tableExists(d, "pending_seen")) {
    d.exec(CLIENT_DDL);
  }
  ensured.add(d);
};

function readDurablePendingRows(db: ReplicaDb): DurablePendingRow[] {
  if (!tableExists(db, "pending_ops")) return [];
  return readPendingRows(db);
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const quoteIdentifier = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;

/** Run one probe; its error text stands in for a result it could not give.
 * The report is read moments before a rebuild drops the tables, over a
 * database already known to be unwell, so no probe may sink the others. */
const probe = <T>(fn: () => T, fallback: (message: string) => T): T => {
  try {
    return fn();
  } catch (error: unknown) {
    return fallback(error instanceof Error ? error.message : String(error));
  }
};

/** The rows of a pending_ops that cannot be read whole, one at a time in id
 * order, up to the first that fails: the prefix the damage left readable.
 * None when even the table's existence cannot be read. */
function salvagePendingRows(db: ReplicaDb): DurablePendingRow[] {
  const whole = probe(() => readDurablePendingRows(db), () => null);
  if (whole !== null) return whole;
  const rows: DurablePendingRow[] = [];
  for (;;) {
    const next = probe(() => readPendingRows(db, rows.at(-1)?.id ?? null), () => []);
    const r = next[0];
    if (r === undefined) return rows;
    rows.push(r);
  }
}

const countRows = (db: ReplicaDb, table: string): number => probe(
  () => Number(db.select(
    `SELECT count(*) AS n FROM ${quoteIdentifier(table)}`, ["n"])[0].n),
  () => -1);

/** FTS5's own consistency check. The second argument (1) makes it compare
 * the index against the external content table as well as checking the
 * index's own structure; without it an index that simply lacks a content
 * row passes, which is the very divergence being diagnosed. */
const ftsIntegrity = (db: ReplicaDb, table: string): string => probe(
  () => {
    db.exec(`INSERT INTO ${quoteIdentifier(table)}(${quoteIdentifier(table)}, rank)` +
            " VALUES ('integrity-check', 1)");
    return "ok";
  },
  (message) => message);

function collectDiagnostics(db: ReplicaDb): ReplicaDiagnostics {
  return {
    sqliteVersion: probe(
      () => sqliteVersion(db),
      (message) => message),
    quickCheck: probe(
      () => quickCheck(db),
      (message) => [message]),
    integrity: {
      blocks_fts: ftsIntegrity(db, "blocks_fts"),
      pages_fts: ftsIntegrity(db, "pages_fts"),
    },
    counts: {
      pages: countRows(db, "pages"),
      blocks: countRows(db, "blocks"),
      pending_ops: countRows(db, "pending_ops"),
      pages_fts_docsize: countRows(db, "pages_fts_docsize"),
      blocks_fts_docsize: countRows(db, "blocks_fts_docsize"),
    },
    meta: {
      cursor: probe(() => getMeta(db, "cursor"), () => null),
      generation: probe(() => getMeta(db, "generation"), () => null),
      schema_version: probe(() => getMeta(db, "schema_version"), () => null),
    },
  };
}

export function buildHandlers(deps: WorkerDeps): RpcHandlers<ReplicaRpc> {
  let dbPromise: Promise<ReplicaDb> | null = null;
  // Whether the replica is usable, decided here — the worker is the only
  // party that can say "there is definitively no database" rather than "I
  // could not ask".
  //
  // Once set, `unusable` (and the memoised `dbPromise` rejection behind
  // it) must persist until close(): a barrier lift kicks a drain that would
  // post batches queued behind an undiscovered poison row, so nothing may
  // clear either before then. close() is the only reset.
  let unusable: ReplicaUnusableError | null = null;
  const db = async (): Promise<ReplicaDb> => {
    if (unusable !== null) throw unusable;
    dbPromise ??= deps.openDb();
    try {
      return await dbPromise;
    } catch (error: unknown) {
      // The original message is carried through verbatim: it is the only
      // diagnostic the banner has. Retention classifies by a type check on
      // this class, never by matching the message, so the message itself is
      // display-only from here on.
      unusable ??= new ReplicaUnusableError(
        error instanceof Error ? error.message : String(error),
      );
      throw unusable;
    }
  };
  /** The carried rows into `d`, with the same fresh-file rule init and
   * enqueue apply: a file with no schema gets one first. */
  const importCarried = (d: ReplicaDb, rows: readonly DurablePendingRow[]): void => {
    if (!tableExists(d, "sync_client_meta")) installSchema(d);
    importPendingRows(d, rows);
  };
  /** Import a carry left by a file replacement that did not finish, discard
   * it, and resolve to the database that now holds its rows.
   *
   * A carry is written only when its replica file has already been judged
   * damaged, and no handler can succeed while one exists (each adopts first
   * and fails if it cannot), so neither file's queue changes while it does.
   * A carry whose write committed holds every pending row the replica held
   * except those the rebase's acks settled, which the server already has;
   * one whose write failed or was cut short holds a subset, possibly none,
   * and the replica it was written from still holds them all. Beyond its
   * queue the replica is a cache the next snapshot refills. That makes two
   * escapes safe, and both are needed: rethrown, each would fail every
   * handler for good, the recovery that could clear it included.
   * - The carry cannot be read as a database at all. A carry write cut
   *   short is rolled back on the next open, to the carry's previous rows or
   *   to an empty file that reads as none, so this means storage damage (or
   *   a journal whose header never reached storage). The write comes before
   *   the replica is unlinked either way, so the replica still holds the
   *   rows, and the carry is discarded unread.
   * - The replica cannot take the rows (a new file torn while it was being
   *   built, or a transient I/O error): the carry's rows are merged with
   *   every row the old file can still be read for, written back to the
   *   carry, and only then is the old file replaced; the new file imports
   *   from that merged carry, so a short carry cannot shed rows only the old
   *   file held. An old file that cannot be read adds none; rows are lost
   *   then only if the carry is short too, which takes both files damaged.
   * Any other read failure (contention, transient I/O) propagates and keeps
   * the carry for the next handler, and so does a replacement that fails in
   * turn: the merged write lands before the old file goes, so the carry is
   * always the rows' sure copy from that point on. */
  const adoptLeftoverCarry = async (d: ReplicaDb): Promise<ReplicaDb> => {
    const carry = deps.carry;
    if (carry?.exists() !== true) return d;
    let rows: DurablePendingRow[];
    try {
      rows = carry.read();
    } catch (error: unknown) {
      if (!isUnreadableFileMessage(messageOf(error))) throw error;
      console.warn("replica: discarding an unreadable carry; the replica file"
                   + " written before it still holds its rows", error);
      carry.discard();
      return d;
    }
    let target = d;
    try {
      importCarried(target, rows);
    } catch (error: unknown) {
      if (!deps.discardDbFile) throw error;
      console.warn("replica: the replica file cannot take the carried rows,"
                   + " replacing it", error);
      const held = probe(() => readDurablePendingRows(target), () => []);
      const kept = mergeCarriedRows(rows, held);
      // committed to the carry before the old file goes, so a failure from
      // here on keeps the merged rows durable instead of only in memory
      carry.write(kept);
      // the new file's ids restart from the kept rows, as after a rebuild
      ackedSeqs.clear();
      // A discard that throws after closing must not leave a closed handle
      // memoised; the carry already holds the rows.
      try { await deps.discardDbFile(); } finally { dbPromise = null; }
      target = await db();
      importCarried(target, kept);
    }
    carry.discard();
    return target;
  };
  /** The database, for every handler that reads or writes the queue. A
   * carry that exists holds rows no replica file is known to hold, so it is
   * imported before any handler touches the queue: an insert first would
   * take the carried ids, and the by-id import would then drop those rows.
   * The recovery internals use db() instead, since mid-replacement the carry
   * is the rows' only copy and must not be adopted into a half-built file;
   * so does diagnostics, which only reads and must report on an unwell
   * database even when an adoption would fail. */
  const ensuredHandles = new WeakSet<ReplicaDb>();
  const queueDb = async (): Promise<ReplicaDb> => {
    const d = await adoptLeftoverCarry(await db());
    ensureClientTables(d, ensuredHandles);
    return d;
  };
  /** "Queue unreadable": the file's pending_ops (or its schema) reads as
   * damaged. Every queue handler would fail the same way for good, a
   * recovery's prepareRecovery included, since a rebuild reads the queue
   * first. The escape is the one adoption takes: the rows that can still be
   * read, merged with any carry, are committed to the carry before the file
   * is replaced, and the new file imports them. Rows past the damage are
   * lost, as they are to every reader. */
  const replaceUnreadableQueue = async (error: unknown): Promise<ReplicaDb> => {
    const carry = deps.carry;
    if (!carry || !deps.discardDbFile) throw error;
    const old = await db();
    console.warn("replica: the pending queue cannot be read, replacing the file"
                 + " with the rows that can", error);
    const carried = carry.exists() ? probe(() => carry.read(), () => []) : [];
    const kept = mergeCarriedRows(carried, salvagePendingRows(old));
    carry.write(kept);
    ackedSeqs.clear();
    try { await deps.discardDbFile(); } finally { dbPromise = null; }
    const fresh = await db();
    importCarried(fresh, kept);
    carry.discard();
    ensureClientTables(fresh, ensuredHandles);
    return fresh;
  };
  /** Whether `error` says the queue itself cannot be read: corruption whose
   * file also fails a plain read of pending_ops. Corruption elsewhere (an
   * FTS index) leaves the queue readable and keeps its own repair. */
  const queueUnreadable = async (error: unknown): Promise<boolean> => {
    if (error instanceof ReplicaUnusableError) return false;
    if (!isUnreadableFileMessage(messageOf(error))) return false;
    let d: ReplicaDb;
    try { d = await db(); } catch { return false; }
    return probe(() => { readDurablePendingRows(d); return false; }, () => true);
  };
  /** `fn` over the queue's database, run once more on a new file when the
   * queue turned out unreadable. */
  const withQueue = async <T>(fn: (d: ReplicaDb) => T | Promise<T>): Promise<T> => {
    try {
      return await fn(await queueDb());
    } catch (error: unknown) {
      if (!(await queueUnreadable(error))) throw error;
      return fn(await replaceUnreadableQueue(error));
    }
  };
  // Batch row id -> the journal seq its server ack named, for batches deleted
  // on an ack, or dropped because a sync payload named them as already
  // applied (the payload carries the stored ack's seq). applyChanges
  // consults it to accept a window fetched while such a batch was still
  // pending, and to refuse one the server answered before an acked commit
  // (see pendingGuard.ts). In memory only: a worker
  // restart starts a fresh pull with a fresh pending snapshot.
  const ackedSeqs = new Map<PendingRowId, SyncSeq>();
  /** Record the seq an ack named for a deleted row, or forget the row when
   * the ack named none. */
  const noteAck = (id: PendingRowId, seq: SyncSeq | null | undefined): void => {
    if (typeof seq === "number" && Number.isFinite(seq)) {
      ackedSeqs.set(id, seq);
    } else {
      ackedSeqs.delete(id);
    }
  };
  /** Record the acked seqs of the rows a payload's applied_batches dropped. */
  const noteDropped = (dropped: readonly DroppedBatch[] | void): void => {
    for (const row of dropped ?? []) noteAck(row.id, row.seq);
  };
  const nowMs = deps.nowMs ?? (() => Date.now());
  const clockMs = deps.clockMs ?? wallClock.now;
  const after = deps.after ?? wallClock.after;
  const newBatchId = deps.newBatchId ?? freshBatchId;
  const applySnapshotToDb = deps.applySnapshot ?? applySnapshot;
  const gate = createRecoveryGate(
    deps.newRecoveryToken ?? (() => crypto.randomUUID()));
  /** The recovery lease the gate holds. The worker frees the gate once
   * clockMs() reaches `deadline` (null: never) unless a commit has begun;
   * every timer is cleared when the lease changes hands, so the one that
   * fires is always this lease's. */
  interface HeldLease {
    token: string;
    fingerprint: string;
    deadline: number | null;
    stopTimer: (() => void) | null;
    committing: boolean;
  }
  let preparedRows: HeldLease | null = null;
  // Remembered so a late renewal, commit or abort can say why it is refused.
  let expiredToken: string | null = null;
  const fingerprint = (rows: readonly DurablePendingRow[]): string =>
    JSON.stringify(rows);
  const stopExpiry = (held: HeldLease): void => {
    held.stopTimer?.();
    held.stopTimer = null;
  };
  const clearPrepared = (token: string): void => {
    if (preparedRows?.token !== token) return;
    stopExpiry(preparedRows);
    preparedRows = null;
  };
  const expire = (held: HeldLease): void => {
    clearPrepared(held.token);
    expiredToken = held.token;
    void gate.abort(held.token).catch(() => undefined);
  };
  const armExpiry = (held: HeldLease): void => {
    if (held.deadline === null) return;
    held.stopTimer = after(Math.max(0, held.deadline - clockMs()), () => {
      held.stopTimer = null;
      // A timer can fire before the deadline the clock reads.
      if (held.deadline !== null && clockMs() < held.deadline) armExpiry(held);
      else expire(held);
    });
  };
  /** The lease `token` names while no commit has begun, or null. A lease
   * whose deadline has passed is expired here first, so no call can revive
   * it in the moment before its timer runs. */
  const liveLease = (token: string): HeldLease | null => {
    const held = preparedRows;
    if (held !== null && !held.committing && held.deadline !== null
        && clockMs() >= held.deadline) {
      expire(held);
    }
    return preparedRows?.token === token && !preparedRows.committing
      ? preparedRows : null;
  };
  const refusal = (token: string): Error =>
    new Error(token === expiredToken ? LEASE_EXPIRED : INVALID_TOKEN);
  const rebuildSchema = (d: ReplicaDb, snapshot?: Snapshot): void => {
    // SQLite DDL is transactional. Keeping the active connection and doing the
    // logical rebuild in one transaction means schema or snapshot failure rolls
    // back to the complete old database, including poisoned durable rows.
    // Teardown order cannot be known for retired schemas. Disable FK actions
    // outside the transaction, then restore enforcement whether commit or
    // rollback wins; the transaction remains the atomic durability boundary.
    // Dropping pending_ops also drops its AUTOINCREMENT counter, so row ids
    // may be reused after this: no recorded acked seq may outlive it.
    ackedSeqs.clear();
    d.exec("PRAGMA foreign_keys=OFF");
    try {
      d.transaction(() => {
        for (const type of ["trigger", "view", "index"] as const) {
          const keyword = type.toUpperCase();
          for (const name of catalogNames(d, type)) {
            d.exec(`DROP ${keyword} IF EXISTS ${quoteIdentifier(name)}`);
          }
        }
        // Drop virtual roots first; SQLite removes their implementation-owned
        // shadow tables. Re-query afterward so only genuinely remaining user
        // tables are dropped directly.
        for (const name of catalogNames(d, "virtual")) {
          d.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`);
        }
        for (const name of catalogNames(d, "table")) {
          d.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`);
        }
        installSchema(d);
        if (snapshot) applySnapshotToDb(d, snapshot, nowMs());
      });
    } finally {
      d.exec("PRAGMA foreign_keys=ON");
    }
  };
  /** rebuildSchema, falling back to a brand-new file. The logical rebuild
   * rewrites the same file, so page-level damage (a broken freelist or page
   * map, which quick_check reports and the FTS checks do not) fails its DROPs
   * with SQLITE_CORRUPT every time, and so does every later reset. Pending
   * rows lose nothing: a reset drops pending_ops either way, and its caller
   * already holds them from prepareRecovery. */
  const rebuildOrReplaceFile = async (snapshot: Snapshot): Promise<void> => {
    try {
      rebuildSchema(await db(), snapshot);
    } catch (error: unknown) {
      rebuildSchema(await replaceFileAfter(error), snapshot);
    }
  };
  /** Delete the damaged file and open a fresh one, if `error` is corruption
   * and the host can delete files; otherwise rethrow `error`.
   * `beforeDiscard` runs once the file is known to be going and before
   * anything is deleted; if it throws, the file is kept. */
  const replaceFileAfter = async (
    error: unknown, beforeDiscard?: () => void,
  ): Promise<ReplicaDb> => {
    if (!deps.discardDbFile || !isCorruptionMessage(messageOf(error))) throw error;
    beforeDiscard?.();
    console.warn("replica: rebuild hit file-level corruption, replacing the file",
                 error);
    try { await deps.discardDbFile(); } finally { dbPromise = null; }
    return db();
  };
  /** A rebase, and on the same file-level damage the same escape, except
   * that a rebase keeps the durable queue: the rejected-batch repair runs one
   * so the valid rows behind a poisoned batch are not posted ahead of it or
   * lost. The rows no ack covers move across verbatim, ids included, since
   * the provider deletes the poisoned row by id afterwards.
   *
   * The rows an ack in `acked` covers are deleted in the snapshot's own
   * transaction, before its replay, so the replica keeps the server's result
   * for them (a rename replay, a conflict, another device's write) instead of
   * their wire text. Only the rest are replayed and, on the replacement
   * path, carried. If the snapshot fails, the deletes roll back with it.
   *
   * The durable boundary: the rows are committed to the carry database
   * before the damaged file and its journal are unlinked. The new file
   * imports them from the carry by id once its schema is installed, and the
   * carry is discarded as soon as that import commits, so a later snapshot
   * failure leaves the rows in the new file and nothing stale behind to be
   * adopted again. From the unlink to that commit the carry is the only
   * copy, which is why every queue handler adopts a leftover carry before it
   * serves. */
  const rebaseOrReplaceFile = async (
    snapshot: Snapshot, rows: readonly DurablePendingRow[],
    acked: readonly AckedBatch[],
  ): Promise<void> => {
    const { settled, remaining } = splitAckedRows(rows, acked);
    try {
      const d = await db();
      const dropped = d.transaction(() => {
        for (const a of settled) deleteBatch(d, a.id, a.batch_id);
        return applySnapshotToDb(d, snapshot, nowMs());
      });
      for (const a of settled) noteAck(a.id, a.seq);
      noteDropped(dropped);
    } catch (error: unknown) {
      // No ack is recorded on this path: the rebuild clears ackedSeqs, and
      // the new file's ids restart from the highest carried one, so an acked
      // id above it may be reused by another batch.
      // No durable place for the rows: keep the damaged file, which still
      // holds them, rather than replace it.
      const carry = deps.carry;
      if (!carry) throw error;
      const fresh = await replaceFileAfter(error, () => {
        try {
          carry.write(remaining);
        } catch (writeError: unknown) {
          // The damaged file keeps the rows. A carry left behind would be
          // adopted as a short copy of them, so it goes now, best effort.
          try { carry.discard(); } catch { /* adoption copes with it */ }
          throw writeError;
        }
      });
      rebuildSchema(fresh);
      importPendingRows(fresh, carry.read());
      carry.discard();
      applySnapshotToDb(fresh, snapshot, nowMs());
    }
  };

  return {
    async enqueue({ ops, batchId }) {
      return gate.run(() => withQueue((d) => {
        // the first edit can beat the socket connect that triggers init():
        // a fresh database gets its schema here so durability never waits.
        // An existing database (any version) is left alone — init() owns
        // schema-mismatch detection and recovery.
        if (!tableExists(d, "sync_client_meta")) installSchema(d);
        return enqueueBatch(d, ops, nowMs(), batchId);
      }));
    },
    async nextBatch() {
      return gate.run(() => withQueue(nextBatch));
    },
    async deleteBatch({ id, batchId, ackedSeq }) {
      return gate.run(() => withQueue((d) => {
        // The payload is typed as requiring both fields, but a caller that
        // bypasses the typed Replica facade (a test, or a future one) can
        // still hand this a value that isn't really one: this is genuine
        // runtime defense, not the brand re-mint the type now does for free.
        if (typeof id !== "number" || typeof batchId !== "string") {
          throw new Error("deleteBatch needs the row's id and batch id");
        }
        // A delete that matched nothing cannot say which batch its seq was
        // for, so it records none and forgets any seq held for the id:
        // forgetting costs at most one refetch, vouching wrongly would let a
        // window apply over a batch it does not carry. Forgetting also drops
        // that seq as a reason to refuse a window; that is safe because a
        // delete matches nothing only after a payload that carried the batch
        // (an applied_batches drop or a rebase settle) removed its row.
        const matched = deleteBatch(d, id, batchId);
        noteAck(id, matched ? ackedSeq : undefined);
        return { pending: pendingCount(d) };
      }));
    },
    async markPoisoned({ id, error, batchId }) {
      return gate.run(() => withQueue((d) => {
        const matched = markPoisoned(d, id, error, batchId);
        return { pending: pendingCount(d), matched };
      }));
    },
    async init() {
      // An unopenable database is db()'s latched ReplicaUnusableError,
      // exactly as it is for every other handler. Consumers derive
      // "no-replica" from that rejection.
      return gate.run(() => withQueue((d) => {
        const fresh = !tableExists(d, "sync_client_meta");
        const pendingBatches = fresh ? [] : readPendingBatches(d);
        if (fresh) installSchema(d);
        return {
          empty: getMeta(d, "generation") === null,
          cursor: parseSyncSeq(Number(getMeta(d, "cursor") ?? 0)) ?? INITIAL_SEQ,
          schemaMismatch: getMeta(d, "schema_version") !== SCHEMA_VERSION,
          pendingBatches,
          plainSpaceTitleCanonicalization:
            plainSpaceTitleCanonicalizationActive(d),
        };
      }));
    },
    async applySnapshot({ snapshot, expectedPendingIds }) {
      return gate.run(() => withQueue((d) => {
        // snapshot.seq plays the role of a window's latest_seq: the server
        // reads MAX(seq) in the same read transaction as the rows, so a
        // snapshot at seq >= an acked batch's seq already carries that batch.
        // One that predates an ack would be applied with the batch neither in
        // it nor pending to replay, so the bootstrap refetches instead.
        const covered = pendingSetStillCovered(
          expectedPendingIds, allBatches(d).map((batch) => batch.id),
          ackedSeqs, snapshot.seq);
        // Bootstrap is single-flight and names its pending set afresh for
        // every attempt, so an acked seq for an id outside this set was noted
        // before the next fetch, which the server answers after that commit:
        // drop it here to keep the map bounded. That holds only while no pull
        // runs beside a bootstrap, which replicaSync ensures: it pulls only
        // once started, and bootstraps only before.
        const expected = new Set(expectedPendingIds);
        for (const id of ackedSeqs.keys()) {
          if (!expected.has(id)) ackedSeqs.delete(id);
        }
        if (!covered) return { status: "pending-changed" };
        noteDropped(applySnapshotToDb(d, snapshot, nowMs()));
        return { status: "applied" };
      }));
    },
    async applyChanges({ feed, expectedPendingIds }) {
      return gate.run(() => withQueue((d) => {
        const currentPendingIds = allBatches(d).map((batch) => batch.id);
        const covered = pendingSetStillCovered(
          expectedPendingIds, currentPendingIds, ackedSeqs, feed.latest_seq);
        // pullLoop is single-flight and snapshots the pending set afresh for
        // every window, so an acked seq for an id outside this snapshot was
        // noted before the next window's fetch, which the server answers
        // after that commit: drop it here to keep the map bounded. As for
        // applySnapshot, this needs no bootstrap running beside the pull.
        const expected = new Set(expectedPendingIds);
        for (const id of ackedSeqs.keys()) {
          if (!expected.has(id)) ackedSeqs.delete(id);
        }
        if (!covered) return { status: "pending-changed" };
        // Only the rows this pull read when it named its pending batches to
        // the server may be dropped as already applied. The cover check above
        // already refuses a window when a row was queued since; passing the
        // ids keeps that rule from resting on it.
        const result = applyChanges(d, feed, nowMs(),
                                    { droppable: expectedPendingIds });
        if (result.status === "applied") noteDropped(result.dropped);
        return result;
      }));
    },
    async pendingBatches() {
      return gate.run(() => withQueue(readPendingBatches));
    },
    async poisonedBatches() {
      return gate.run(() => withQueue((d) =>
        tableExists(d, "pending_ops") ? poisonedBatches(d) : []));
    },
    async pendingCount() {
      return gate.run(() => withQueue(pendingCount));
    },
    async localApi(req) {
      return gate.run(() => withQueue((d) => {
        takeOffRefused(d, req.nowMs);
        return handleLocalApi(d, req, { newBatchId });
      }));
    },
    async prepareRecovery(payload) {
      const expiresAtMs = Number(payload?.expiresAtMs);
      const hasDeadline = Number.isFinite(expiresAtMs);
      const prepared = await gate.prepare(async () => {
        const { batches, durableRows } = await withQueue((d) => ({
          batches: readPendingBatches(d), durableRows: readDurablePendingRows(d),
        }));
        if (hasDeadline && clockMs() >= expiresAtMs) {
          throw new Error("recovery preparation expired");
        }
        return { batches, fingerprint: fingerprint(durableRows) };
      });
      if (hasDeadline && clockMs() >= expiresAtMs) {
        await gate.abort(prepared.token);
        throw new Error("recovery preparation expired");
      }
      preparedRows = {
        token: prepared.token,
        fingerprint: prepared.value.fingerprint,
        deadline: hasDeadline ? expiresAtMs : null,
        stopTimer: null,
        committing: false,
      };
      armExpiry(preparedRows);
      return { token: prepared.token, batches: prepared.value.batches };
    },
    async renewRecovery({ token, expiresAtMs }) {
      if (!Number.isFinite(expiresAtMs)) {
        throw new Error("invalid lease deadline");
      }
      const held = liveLease(token);
      if (held === null) throw refusal(token);
      // The later deadline wins: a renewal delivered late never shortens it.
      if (held.deadline !== null && expiresAtMs > held.deadline) {
        held.deadline = expiresAtMs;
        stopExpiry(held);
        armExpiry(held);
      }
      return null;
    },
    async commitRecovery({ token, input }) {
      const held = liveLease(token);
      if (held === null) throw refusal(token);
      // The commit is not under the lease: once it begins, nothing expires it.
      held.committing = true;
      stopExpiry(held);
      try {
        await gate.commit(token, async () => {
          const current = readDurablePendingRows(await queueDb());
          if (fingerprint(current) !== held.fingerprint) {
            throw new Error("pending rows changed during recovery");
          }
          if (input.kind === "reset") {
            await rebuildOrReplaceFile(input.snapshot);
          } else {
            await rebaseOrReplaceFile(input.snapshot, current, input.acked);
          }
        });
        return null;
      } finally {
        clearPrepared(token);
      }
    },
    async abortRecovery(token) {
      if (liveLease(token) === null) throw refusal(token);
      clearPrepared(token);
      await gate.abort(token);
      return null;
    },
    async diagnostics() {
      // db(), not queueDb(): see queueDb
      return gate.run(async () => collectDiagnostics(await db()));
    },
    async close() {
      return gate.run(async () => {
        await deps.closeDb?.();
        // The only re-arm. A new open may now be attempted, and may succeed.
        dbPromise = null;
        unusable = null;
        return null;
      });
    },
  };
}
