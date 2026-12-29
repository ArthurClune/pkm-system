// pattern: Imperative Shell
// Puts batches an earlier page load made, and did not get stored, into the
// queue where they belong. Not enqueueBatch, which stores a batch at the end,
// fills in missing base hashes from text the user may never have seen, and
// records this replica's cursor as the one the batch was made at.

import { replayPending } from "./apply";
import type { PutBackBatch } from "./client";
import { SCHEMA_VERSION } from "./clientSchema";
import type { ReplicaDb } from "./db";
import { getMeta } from "./meta";
import { queueFromFirstMissing } from "./putBackOrder";
import { type DurablePendingRow, readFollows, readPendingRows } from "./queue";
import { ackedInLog, recordEnqueue } from "./replayLog";
import { rewind } from "./rewind";

const append = (db: ReplicaDb, row: Omit<DurablePendingRow, "id">): void => {
  db.exec("INSERT INTO pending_ops(batch_id, ops_json, poisoned, error)" +
          " VALUES (?, ?, ?, ?)",
          [row.batch_id, row.ops_json, row.poisoned, row.error]);
};

/** `batches` is everything the page kept, in the order it was made. One that
 * has a row is not stored again: it says where those before it go. Nor is one
 * the server has acked since the last window, which the replica still shows.
 * Row ids only rise, so every row after a batch put in its place gets a new
 * id. */
export function putBackBatches(db: ReplicaDb, batches: readonly PutBackBatch[],
                               nowMs: number): void {
  const acked = ackedInLog(db);
  const tail = queueFromFirstMissing(
    readPendingRows(db), batches.filter((b) => !acked.has(b.batchId)),
    readFollows(db));
  if (tail.length === 0) return;
  const generation = getMeta(db, "generation");
  db.transaction(() => {
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const next of tail) {
      if ("row" in next) {
        // Not deleteBatch, which forgets the batch's cursor and stamp.
        db.exec("DELETE FROM pending_ops WHERE id = ?", [next.row.id]);
        append(db, next.row);
        continue;
      }
      const { batchId, ops, seen } = next.batch;
      append(db, { batch_id: batchId, ops_json: JSON.stringify(ops),
                   poisoned: 0, error: null });
      recordEnqueue(db, batchId, nowMs);
      if (seen !== null && seen.generation === generation) {
        db.exec("INSERT OR REPLACE INTO pending_seen(batch_id, seen_seq)" +
                " VALUES (?, ?)", [batchId, seen.cursor]);
      }
    }
    // The rewind names today's columns, which a file of another schema may
    // lack. The reset that file is due sends the queue and rebuilds the rest,
    // so there the rows alone matter, and a throw would lose them.
    if (getMeta(db, "schema_version") !== SCHEMA_VERSION) return;
    replayPending(db, nowMs, rewind(db, "pending"));
  });
}
