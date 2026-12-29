// pattern: Imperative Shell
// The durable op queue (docs/architecture/sync-and-offline.md § The replica):
// pending batches live INSIDE the replica database as wire-format JSON, so
// queued offline edits survive tab refresh and browser restart. update_text
// captures a current base_text_hash only when one is not already supplied;
// explicit snapshot hashes are preserved, and a user's own edit chain therefore
// flushes cleanly (op N leaves the text op N+1's hash matches). When it fills a
// hash it also fills a missing page_title, from the replica's own pages table,
// so the daily-note conflict header the server writes on a missing block can
// name the page. delete captures a base_subtree_hash of the block and its
// descendants the same way, only when none is supplied, so a delete after its
// child's delete in one batch hashes what that left. Poisoned batches (server
// terminal 4xx, see sync/rejection.ts) are set aside, never retried forever
// (docs/architecture/sync-recovery.md § A batch the server rejects).

import type { BatchId, BlockUid, CanonicalTitle, SyncSeq } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { describeTextLimit, findOpTextLimitViolation } from "../grammar/textLimits";
import type { Columns } from "./columns.gen";
import type { PendingBatch, PendingRowId, PoisonedBatch } from "./client";
import type { ReplicaDb } from "./db";
import { LocalOpError, tryLocalOp } from "./localOps";
import { getMeta, setMeta } from "./meta";
import { parsePendingOps } from "./pendingOps";
import { forgetEnqueue, recordEnqueue } from "./replayLog";
import { sha256Hex } from "./sha256";
import { subtreeHash } from "./subtreeHash";
import { describeOpTitleViolation, findOpTitleViolation } from "./titles";
import { wellFormedOps } from "./wellFormed";

const currentText = (db: ReplicaDb, uid: BlockUid): string | null => {
  const rows = db.select(
    "SELECT text FROM blocks WHERE uid = ?", ["text"], [uid]);
  return rows.length > 0 ? rows[0].text : null;
};

const currentPageTitle = (db: ReplicaDb,
                          uid: BlockUid): CanonicalTitle | null => {
  const rows = db.select(
    "SELECT p.title FROM blocks b JOIN pages p ON p.id = b.page_id" +
    " WHERE b.uid = ?", ["title"], [uid]);
  return rows.length > 0 ? rows[0].title : null;
};

/** (uid, text) of `uid` and every descendant, or null when the replica has
 * no row for `uid`. Same visited-path guard as the server's subtree walk
 * (ops_apply._subtree_deepest_first): a proper tree never revisits a uid, so
 * the guard only ever ends the walk on already-corrupted parent links. */
const currentSubtreePairs = (db: ReplicaDb,
                             uid: BlockUid): [BlockUid, string][] | null => {
  const rows = db.select(
    `WITH RECURSIVE sub(uid, text, path) AS (
       SELECT uid, text, ',' || uid || ',' FROM blocks WHERE uid = ?
       UNION ALL
       SELECT b.uid, b.text, s.path || b.uid || ','
         FROM sub s JOIN blocks b ON b.parent_uid = s.uid
        WHERE instr(s.path, ',' || b.uid || ',') = 0
     ) SELECT uid, text FROM sub`, ["uid", "text"], [uid]);
  return rows.length > 0 ? rows.map((r) => [r.uid, r.text]) : null;
};

/** The sync_client_meta key of the pairs that readFollows gives. */
const PENDING_FOLLOWS = "pending_follows";

/** For a pending batch, the one its page could not store that it was made
 * after: a later page load puts that one back ahead of it. A pair holds for
 * good, since no batch id is used twice, so one whose row or whose other batch
 * is gone places nothing. Damage reads as none: the order alone rests on it. */
export function readFollows(db: ReplicaDb): Map<string, string> {
  try {
    return new Map(JSON.parse(getMeta(db, PENDING_FOLLOWS) ?? "[]") as
                   [string, string][]);
  } catch {
    return new Map();
  }
}

/** Drops the pairs of rows that are gone, so that the record cannot grow. */
function recordFollows(db: ReplicaDb, batchId: BatchId, ahead: BatchId): void {
  const pending = new Set<string>(db.select(
    "SELECT batch_id FROM pending_ops", ["batch_id"]).map((r) => r.batch_id));
  const pairs = [...readFollows(db)].filter(([row]) => pending.has(row));
  setMeta(db, PENDING_FOLLOWS, JSON.stringify([...pairs, [batchId, ahead]]));
}

/** `ahead`: the last batch made before this one that is not stored and that a
 * later page load could put back. */
export function enqueueBatch(db: ReplicaDb, sent: BlockOp[], nowMs: number,
                             batchId: BatchId, ahead?: BatchId): {
  pending: number;
  batchId: BatchId;
} {
  // Normalised before the optimistic apply and the stored row, so the
  // replica never holds text the server would store differently; the
  // offline shim enqueues here without going through the op queue.
  const ops = wellFormedOps(sent);
  // The server's guard, mirrored so no producer queues a batch it would
  // always refuse; judged before titles, in the server's order, since the
  // title pass scans every text it is handed.
  const overLimit = findOpTextLimitViolation(ops);
  if (overLimit !== null) {
    throw new LocalOpError(
      `block ${overLimit.uid}: ${describeTextLimit(overLimit.violation)}`);
  }
  const violation = findOpTitleViolation(ops);
  if (violation !== null) {
    throw new LocalOpError(describeOpTitleViolation(violation), violation);
  }
  if (ops.length > 0) {
    db.transaction(() => {
      // a replay stamps the batch's rows with this time, as this apply does
      recordEnqueue(db, batchId, nowMs);
      const augmented: BlockOp[] = [];
      for (const op of ops) {
        let wireOp: BlockOp = op;
        if (op.op === "update_text" && op.base_text_hash === undefined) {
          // capture BEFORE this op's own optimistic apply
          const base = currentText(db, op.uid);
          // block unknown locally -> no hash: server applies plain LWW
          if (base !== null) {
            // page_title rides only with a hash filled here; a caller-hashed
            // op is stored exactly as sent. A filled copy can differ from the
            // fallback-lane copy opQueue keeps of the same batch_id
            // when a reply is lost: the server's replay hash ignores both
            // fields, so the second delivery still replays.
            const title = op.page_title === undefined
              ? currentPageTitle(db, op.uid) : null;
            wireOp = {
              ...op,
              base_text_hash: sha256Hex(base),
              ...(title !== null ? { page_title: title } : {}),
            };
          }
        } else if (op.op === "delete" && op.base_subtree_hash === undefined
                   && op.copy_unless === undefined) {
          // capture BEFORE this op's own optimistic apply; a block unknown
          // locally goes out hashless and the server deletes it unguarded
          const pairs = currentSubtreePairs(db, op.uid);
          if (pairs !== null) {
            wireOp = { ...op, base_subtree_hash: subtreeHash(pairs) };
          }
        }
        augmented.push(wireOp);
        // Optimistic apply is a best-effort CACHE update; persistence must
        // never depend on it. During the bootstrap window ops legitimately
        // reference blocks the replica has not hydrated yet — skip the
        // local effect and keep the op on the wire; the feed's
        // replay applies it once the rows exist.
        tryLocalOp(db, wireOp, nowMs, { batchId });
      }
      db.exec("INSERT INTO pending_ops(batch_id, ops_json) VALUES (?, ?)",
              [batchId, JSON.stringify(augmented)]);
      if (ahead !== undefined) recordFollows(db, batchId, ahead);
      // a replica with no generation has no feed position to vouch for
      if (getMeta(db, "generation") !== null) {
        db.exec("INSERT OR REPLACE INTO pending_seen(batch_id, seen_seq)" +
                " VALUES (?, ?)",
                [batchId, Number(getMeta(db, "cursor") ?? 0)]);
      }
    });
  }
  return { pending: pendingCount(db), batchId };
}

const toBatch = (r: Pick<Columns, "pending_row_id" | "batch_id" | "ops_json"
                         | "poisoned"> & { joined_seen_seq?: SyncSeq | null }
): PendingBatch => ({
  id: r.pending_row_id,
  batch_id: r.batch_id,
  ops: parsePendingOps(r.ops_json),
  poisoned: r.poisoned !== 0,
  ...(r.joined_seen_seq != null ? { seen_seq: r.joined_seen_seq } : {}),
});

export function nextBatch(db: ReplicaDb): PendingBatch | null {
  const rows = db.select(
    "SELECT o.id AS pending_row_id, o.batch_id, o.ops_json, o.poisoned," +
    " s.seen_seq AS joined_seen_seq" +
    " FROM pending_ops o LEFT JOIN pending_seen s ON s.batch_id = o.batch_id" +
    " WHERE o.poisoned = 0 ORDER BY o.id LIMIT 1",
      ["pending_row_id", "batch_id", "ops_json", "poisoned", "joined_seen_seq"]);
  return rows.length > 0 ? toBatch(rows[0]) : null;
}

/** All queued batches, oldest first, poisoned included — the recovery
 * flush wants the full picture. Reads only the migration-stable columns
 * (docs/architecture/sync-and-offline.md § The replica). */
export function allBatches(db: ReplicaDb): PendingBatch[] {
  return db.select(
    "SELECT id AS pending_row_id, batch_id, ops_json, poisoned FROM pending_ops ORDER BY id",
      ["pending_row_id", "batch_id", "ops_json", "poisoned"],
  ).map(toBatch);
}

const poisonDetails = (error: string | null): Pick<PoisonedBatch,
  "status" | "message"> => {
  if (error !== null) {
    try {
      const parsed = JSON.parse(error) as { status?: unknown; message?: unknown };
      if (typeof parsed.status === "number" && typeof parsed.message === "string") {
        return { status: parsed.status, message: parsed.message };
      }
    } catch { /* not the stored shape: read as the generic rejection */ }
  }
  return { status: 400, message: "rejected batch from a previous session" };
};

/** Rejected rows are queried separately from allBatches so the
 * schema-mismatch recovery read stays limited to migration-stable columns. */
export function poisonedBatches(db: ReplicaDb): PoisonedBatch[] {
  return db.select(
    "SELECT id AS pending_row_id, batch_id, ops_json, error AS pending_error"
    + " FROM pending_ops" +
    " WHERE poisoned != 0 ORDER BY id", ["pending_row_id", "batch_id", "ops_json", "pending_error"],
  ).map((row) => ({
    id: row.pending_row_id,
    batch_id: row.batch_id,
    ops: parsePendingOps(row.ops_json),
    ...poisonDetails(row.pending_error),
  }));
}

export function pendingCount(db: ReplicaDb): number {
  return Number(db.select(
    "SELECT COUNT(*) AS n FROM pending_ops WHERE poisoned = 0", ["n"])[0].n);
}

/** Delete one row, matched by id AND batch id; returns whether it matched.
 * A row id alone is not an identity: a reset or a file replacement restarts
 * the AUTOINCREMENT ids, so a delete that was queued for a batch the
 * rebuild dropped would otherwise remove the new batch that took its id. */
export function deleteBatch(db: ReplicaDb, id: PendingRowId, batchId: BatchId): boolean {
  const matches = db.select(
    "SELECT id AS pending_row_id FROM pending_ops WHERE id = ? AND batch_id = ?", ["pending_row_id"], [id, batchId]);
  if (matches.length === 0) return false;
  db.transaction(() => {
    db.exec("DELETE FROM pending_ops WHERE id = ? AND batch_id = ?", [id, batchId]);
    db.exec("DELETE FROM pending_seen WHERE batch_id = ?", [batchId]);
    forgetEnqueue(db, batchId);
  });
  return true;
}

export function markPoisoned(db: ReplicaDb, id: PendingRowId, error: string,
                             batchId: BatchId): boolean {
  const matches = db.select(
    "SELECT id AS pending_row_id FROM pending_ops WHERE id = ? AND batch_id = ?", ["pending_row_id"], [id, batchId]);
  if (matches.length === 0) return false;
  db.exec(
    "UPDATE pending_ops SET poisoned = 1, error = ? WHERE id = ? AND batch_id = ?",
    [error, id, batchId]);
  return true;
}

/** A pending_ops row exactly as stored, for moving the queue between files. */
export interface DurablePendingRow {
  id: PendingRowId;
  batch_id: BatchId;
  ops_json: string;
  poisoned: number;
  error: string | null;
}

/** Every pending_ops row exactly as stored, in id order. With `after` (null
 * for "before the first row"), only the one row that follows it, so a walk
 * that hits a damaged row stops with the prefix it already read. */
export function readPendingRows(
  db: ReplicaDb, after?: PendingRowId | null,
): DurablePendingRow[] {
  const bound = after === undefined ? "" : " WHERE id > ?";
  const limit = after === undefined ? "" : " LIMIT 1";
  return db.select(
    "SELECT id AS pending_row_id, batch_id, ops_json, poisoned," +
    ` error AS pending_error FROM pending_ops${bound} ORDER BY id${limit}`,
    ["pending_row_id", "batch_id", "ops_json", "poisoned", "pending_error"],
    after === undefined ? [] : [after ?? -1],
  ).map((r) => ({
    id: r.pending_row_id, batch_id: r.batch_id, ops_json: r.ops_json,
    poisoned: r.poisoned, error: r.pending_error,
  }));
}

/** Insert `rows` verbatim, ids included, in one transaction. Ids are kept
 * because the provider deletes a poisoned row by id after a repair and acked
 * seqs key on ids; a row whose id is already present is left as it is, so
 * importing the same rows twice is a no-op. */
export function importPendingRows(
  db: ReplicaDb, rows: readonly DurablePendingRow[],
): void {
  db.transaction(() => {
    for (const row of rows) {
      db.exec(
        "INSERT OR IGNORE INTO pending_ops(id, batch_id, ops_json, poisoned, error)" +
        " VALUES (?, ?, ?, ?, ?)",
        [row.id, row.batch_id, row.ops_json, row.poisoned, row.error]);
    }
  });
}
