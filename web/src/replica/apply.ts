// pattern: Imperative Shell
// Feed application: snapshot bootstrap and windowed changes upserts
// (docs/architecture/sync-and-offline.md § Applying a window over pending
// edits). Each window applies in ONE transaction: it
// rewinds the pending batches' effects (rewind.ts), puts back those of the
// batches it names that this took off (freezeApplied), applies page and
// sidebar tombstones -> pages -> blocks -> block tombstones -> sidebar, then
// replays the pending batches as a first apply, under transaction-scoped
// deferred FKs so intra-window row order never matters for FKs; it matters for
// the UNIQUE titles, which is why page and sidebar tombstones lead and
// colliding titles are parked, and for the block cascade, which is why block
// tombstones follow the upserts and wait for the window that reaches the
// journal head (applyWindow). Upserts are idempotent -- re-pulling any window
// is safe. The base schema's FTS triggers maintain the local search index on
// every upsert.
//
// Deferred FKs move every violation to the outer COMMIT, so neither the
// savepoints replayPending rolls back to nor a try/catch around a single op
// can see one. Two guards keep that from wedging sync:
//   - replayPending checks each batch with a targeted pre-check
//     (targetedFkHit) that reads only the rows the batch wrote. A hit rolls
//     the batch back to its savepoint and redoes it under whole-database
//     `PRAGMA foreign_key_check` diffs: the batch as a whole, then, when it
//     ADDS a violation, op by op, rolling back each op that adds one, so an
//     unappliable optimistic op is skipped like any other instead of
//     poisoning the COMMIT. The pragma reads violations whatever
//     `foreign_keys`/`defer_foreign_keys` say, so this also protects the
//     reset rebuild, which runs with FKs off.
//   - applyChanges turns an FK failure at COMMIT into `needs-bootstrap` rather
//     than throwing: the window rolled back and the cursor never advanced, so
//     rethrowing would refetch the same dependency-incomplete window forever.
//     applySnapshot still throws -- a snapshot ships the whole graph, so a
//     dangling row in one means something is genuinely wrong.

import type { BatchId, BlockUid, CanonicalTitle, PageId, SidebarEntryId,
              SyncSeq } from "../api/brands";
import type { components } from "../api/types";
import { appliedPendingRows } from "./ackedRows";
import { reindexBlockRefs } from "./blockRefs";
import type { DroppedBatch, PendingBatch, PendingRowId } from "./client";
import { foreignKeyViolations, type ReplicaDb, rollbackToSavepoint,
         type SqlValue } from "./db";
import { tryLocalOp } from "./localOps";
import { deleteMeta, getMeta, setMeta,
         setPlainSpaceTitleCanonicalization } from "./meta";
import { parseTombstoneId, tombstoneIdOfWire, type TombstoneId } from "../sync/wire";
import { allBatches, deleteBatch } from "./queue";
import { dropStrandedLocalPages, reconcileActivationPageTitles,
         reconcilePage } from "./reconcile";
import { clearReplayLog, dropWindowRecords, enqueuedAt,
         recordEnqueue } from "./replayLog";
import { type FreedPages, rewind } from "./rewind";

export type Changes = components["schemas"]["ChangesPayload"];
export type Snapshot = components["schemas"]["SnapshotPayload"];
export type SyncBlock = components["schemas"]["SyncBlock"];
export type SyncPage = components["schemas"]["SyncPage"];
export type SyncTombstone = components["schemas"]["SyncTombstone"];

type AppliedBatch = components["schemas"]["AppliedBatch"];

/** `dropped` lists the pending rows the window named as already applied and
 * deleted (see dropAppliedPending); it is absent when there were none. */
export type ApplyResult =
  | { status: "applied"; cursor: SyncSeq; dropped?: readonly DroppedBatch[] }
  | { status: "needs-bootstrap" }
  | { status: "pending-changed" };

const upsertPage = (db: ReplicaDb, p: SyncPage): void => {
  db.exec(
    "INSERT INTO pages(id, title, created_at, updated_at) VALUES (?,?,?,?)" +
    " ON CONFLICT(id) DO UPDATE SET title = excluded.title," +
    " created_at = excluded.created_at, updated_at = excluded.updated_at",
    [p.id, p.title, p.created_at, p.updated_at]);
};

const upsertBlock = (db: ReplicaDb, b: SyncBlock): void => {
  db.exec(
    "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text, heading," +
    " collapsed, created_at, updated_at, view_type) VALUES (?,?,?,?,?,?,?,?,?,?)" +
    " ON CONFLICT(uid) DO UPDATE SET page_id = excluded.page_id," +
    " parent_uid = excluded.parent_uid, order_idx = excluded.order_idx," +
    " text = excluded.text, heading = excluded.heading," +
    " collapsed = excluded.collapsed, created_at = excluded.created_at," +
    " updated_at = excluded.updated_at, view_type = excluded.view_type",
    [b.uid, b.page_id, b.parent_uid, b.order_idx, b.text, b.heading,
     b.collapsed, b.created_at, b.updated_at, b.view_type]);
  // refs are server-derived from the block's current text: replace wholesale
  db.exec("DELETE FROM refs WHERE src_block_uid = ?", [b.uid]);
  for (const r of b.refs) {
    db.exec("INSERT OR IGNORE INTO refs VALUES (?,?,?)",
            [b.uid, r.target_page_id, r.kind] as SqlValue[]);
  }
  // block_refs are never shipped over sync: derived locally here
  // and in localOps.ts through the one composition (see blockRefs.ts).
  reindexBlockRefs(db, b.uid, b.text);
};

/** The pending rows a payload names in `applied_batches` (the batch is
 * already in the server's applied_batches as of the read that hydrated the
 * payload); see appliedPendingRows for which rows qualify. All are deleted
 * here, before the rewind and the replay, but for those `toReplay` holds,
 * which freezeApplied deletes.
 *
 * A batch's writes and its applied_batches row commit together, so a named
 * batch is one whose effects the payload's rows already show, however its
 * ack is faring, or for a window short of the head (one with `since`)
 * will show later. Replaying it would apply it a second time over its own
 * echo. Deleting the row here is what the drain does on the ack; its
 * caller settles the row's delivery as the ack would. A window whose
 * transaction rolls back keeps the rows. */
function dropAppliedPending(db: ReplicaDb,
                            applied: readonly AppliedBatch[] | undefined,
                            droppable?: readonly PendingRowId[],
                            since?: number): ReturnType<typeof appliedPendingRows> {
  if (applied === undefined || applied.length === 0) {
    return { dropped: [], toReplay: new Set() };
  }
  const named = appliedPendingRows(
    allBatches(db), applied,
    droppable === undefined ? undefined : new Set(droppable), since);
  for (const row of named.dropped) {
    if (!named.toReplay.has(row.id)) deleteBatch(db, row.id, row.batch_id);
  }
  return named;
}

/** Returns the pending rows the snapshot named as applied and deleted. */
export function applySnapshot(db: ReplicaDb, snap: Snapshot,
                              nowMs: number = Date.now()): DroppedBatch[] {
  return db.transaction(() => {
    db.exec("PRAGMA defer_foreign_keys = ON");
    // wipe order respects FKs anyway (refs -> blocks -> pages)
    db.exec("DELETE FROM refs");
    db.exec("DELETE FROM block_refs");
    db.exec("DELETE FROM blocks");
    // every local (negative-id) page goes too, so the snapshot's pages meet
    // none to reconcile
    db.exec("DELETE FROM pages");
    db.exec("DELETE FROM sidebar_entries");
    // the snapshot is every row's base; the replay below records afresh
    clearReplayLog(db);
    for (const p of snap.pages) upsertPage(db, p);
    for (const b of snap.blocks) upsertBlock(db, b);
    for (const s of snap.sidebar) {
      db.exec("INSERT INTO sidebar_entries(id, title, order_idx) VALUES (?,?,?)",
              [s.id, s.title, s.order_idx]);
    }
    setMeta(db, "cursor", String(snap.seq));
    setMeta(db, "generation", snap.generation);
    deleteMeta(db, DEFERRED_BLOCK_TOMBSTONES); // the snapshot is the whole state
    setPlainSpaceTitleCanonicalization(
      db, snap.plain_space_title_canonicalization);
    const { dropped } = dropAppliedPending(db, snap.applied_batches);
    replayPending(db, nowMs, new Map());
    return dropped;
  });
}

/** Replay the queued optimistic batches as a first apply, after an
 * authoritative write.
 *
 * Any snapshot or feed window may overwrite state that queued batches had
 * applied optimistically (edits race their own echo through the sync
 * protocol on every bootstrap and pull). Losing that state doesn't just
 * revert the visible text — the NEXT update_text would capture a stale
 * base_text_hash and manufacture a spurious daily-note conflict header
 * server-side.
 * The caller has removed every pending effect first (a snapshot wipes; a
 * window rewinds), so each batch applies to the replica exactly as its
 * enqueue did, and records its pre-images afresh. It is stamped with its
 * enqueue time, so a pending row keeps the stamps its first apply gave it;
 * a batch with no replay_batches row (queued before the log existed, or
 * imported by a rebuild) takes this call's time and keeps it from then on.
 * Rejected batches remain durable only while repair is pending: they are
 * skipped here, so their optimistic effects leave with the rewind, and the
 * provider deletes their rows before delivery resumes.
 * A replayed batch is one the server has not acknowledged: a rebase commit
 * deletes the batches its flush got acks for before the snapshot applies,
 * since what the server saved for them can differ from their wire text, and
 * a payload's applied_batches deletes the batches it already holds
 * (dropAppliedPending). The exception is `only`, those that freezeApplied
 * replays. Every other batch replayed here still flushes to the server
 * unchanged.
 * An op whose block or parent the feed removed is skipped, as the server
 * skips it, and an op that still throws is rolled back alone (tryLocalOp).
 * An op whose rows dangle counts as no-longer-applicable too: deferred FKs
 * let the op itself succeed, so each batch is first screened by
 * targetedFkHit, and only a batch it flags is rolled back to its savepoint
 * and compared against the whole-database violation set taken there (see the
 * file header). That baseline is the state the previous batch left, so a
 * rowid a delete just freed cannot hide a later dangling insert behind the
 * old key. Reuse within ONE batch (a delete and a dangling insert together)
 * can still match a baseline key; that is harmless, since on the window path
 * the dangling baseline row fails the deferred COMMIT anyway (needs-bootstrap)
 * and on the snapshot/reset path the baseline starts empty. Rows are never
 * deleted here -- the queue is the user's intent and still flushes to the
 * server. */
export function replayPending(db: ReplicaDb, nowMs: number, freed: FreedPages,
                              only?: ReadonlySet<PendingRowId>): void {
  const batches = allBatches(db).filter((b) => !b.poisoned && only?.has(b.id) !== false);
  if (batches.length === 0) return; // nothing to replay, nothing to check
  for (const b of batches) {
    let stamp = enqueuedAt(db, b.batch_id);
    if (stamp === null) {
      recordEnqueue(db, b.batch_id, nowMs);
      stamp = nowMs;
    }
    db.exec("SAVEPOINT replay_batch");
    replayOps(db, b, stamp, freed, null);
    if (targetedFkHit(db, b.batch_id)) {
      rollbackToSavepoint(db, "replay_batch");
      const before = fkViolations(db);
      replayOps(db, b, stamp, freed, null);
      if (addsFkViolation(before, fkViolations(db))) {
        rollbackToSavepoint(db, "replay_batch");
        replayOps(db, b, stamp, freed, before);
      }
    }
    db.exec("RELEASE replay_batch");
  }
}

/** Makes acked batches of `toReplay`, those that a window short of the head
 * names and that lay behind a pending one (appliedPendingRows). Call once the
 * pending effects are off. The server has these and none of the batches still
 * pending, so they go on first, whatever their place in the queue. Their
 * records then lie under those of every pending batch, and no later rewind of
 * the pending ones takes them off. */
function freezeApplied(db: ReplicaDb, dropped: readonly DroppedBatch[],
                       toReplay: ReadonlySet<PendingRowId>, nowMs: number,
                       freed: FreedPages): void {
  if (toReplay.size === 0) return;
  replayPending(db, nowMs, freed, toReplay);
  for (const row of dropped) {
    if (toReplay.has(row.id)) deleteBatch(db, row.id, row.batch_id);
  }
}

/** Takes the refused batches' effects off the rows, as the next window would,
 * and leaves what waits behind them. The batches stay queued for the repair.
 * Reading a page around them instead, by the pages they name, would miss a
 * refused block that a later batch has moved. */
export function takeOffRefused(db: ReplicaDb, nowMs: number): void {
  const shown = db.select(
    "SELECT 1 AS n FROM pending_ops p WHERE p.poisoned != 0 AND EXISTS" +
    " (SELECT 1 FROM replay_log WHERE batch_id = p.batch_id) LIMIT 1", ["n"]);
  if (shown.length === 0) return;
  db.transaction(() => {
    db.exec("PRAGMA defer_foreign_keys = ON");
    replayPending(db, nowMs, rewind(db, "pending"));
  });
}

/** Whether a batch just replayed may have added an FK violation, read from
 * the rows it touched alone; false guarantees `foreign_key_check` gained no
 * key, a hit only sends the batch to the whole-database comparison.
 *
 * Soundness: a new violation needs a child row the batch wrote or a parent it
 * deleted. Every blocks/refs/block_refs write is preceded by a replay_log
 * record of the block's uid under the batch id (replayLog.ts), and pages are
 * only inserted or touched, never deleted, so the records name every row to
 * look at. A deleted parent's dependants need no check: with FKs on (deferred
 * FKs still cascade) they go with it, and with FKs off (the reset rebuild)
 * the delete removes the block's refs and block_refs rows itself and
 * subtreeUids takes its children, except one the path match misses (CHILD
 * below). A recorded block's own parent is never checked: create and move
 * place only under an existing parent (missingTarget/placementFor).
 * PAGE is the only check of any block's page_id. The clauses:
 *   PAGE   a block on a recorded page that has no pages row. The only clause
 *          that sees an op whose NULL uid INSERT OR IGNORE left unrecorded;
 *          it relies on touchPage following every blocks.page_id write.
 *   CHILD  a block whose parent_uid is a recorded uid with no blocks row
 *          (FKs off; reachable when subtreeUids' path match skips the
 *          child: its uid is NULL, as instr over a NULL is NULL, or holds
 *          a ',' and sits inside the parent's path. The row check refuses
 *          such a uid, but runs only in tests).
 * The schema-pin test fails when a table gains an FK, which is the cue to
 * revisit these clauses. */
export const targetedFkHit = (db: ReplicaDb, batchId: BatchId): boolean =>
  db.select(
    `WITH u(key) AS (SELECT key FROM replay_log
                      WHERE batch_id = ?1 AND kind = 'block'),
          p(id)  AS (SELECT CAST(key AS INTEGER) FROM replay_log
                      WHERE batch_id = ?1 AND kind = 'page')
     SELECT
       EXISTS(SELECT 1 FROM p
               WHERE NOT EXISTS(SELECT 1 FROM pages WHERE id = p.id)
                 AND EXISTS(SELECT 1 FROM blocks WHERE page_id = p.id))
       OR EXISTS(SELECT 1 FROM u
                  WHERE NOT EXISTS(SELECT 1 FROM blocks WHERE uid = u.key)
                    AND EXISTS(SELECT 1 FROM blocks WHERE parent_uid = u.key))
       AS n`, ["n"],
    [batchId])[0].n === 1;

/** Apply a batch's ops one at a time (tryLocalOp). Given a baseline, an op
 * that adds an FK violation to it is rolled back too. */
function replayOps(db: ReplicaDb, b: PendingBatch, stamp: number,
                   freed: FreedPages,
                   baseline: Set<string> | null): void {
  let current = baseline;
  const addsNone = (): boolean => {
    if (current === null) return true;
    const after = fkViolations(db);
    if (addsFkViolation(current, after)) return false;
    current = after;
    return true;
  };
  for (const op of b.ops) {
    tryLocalOp(db, op, stamp, { batchId: b.batch_id, freed }, addsNone);
  }
}

/** Identities of the rows currently violating an FK. Readable inside a
 * transaction and independent of the enforcement pragmas, which is what makes
 * it usable under both deferred FKs and the reset path's `foreign_keys=OFF`.
 *
 * `PRAGMA foreign_key_check` reports `rowid = NULL` for a WITHOUT ROWID
 * child (`refs`, `block_refs`), so distinct violating rows on those tables
 * can collapse to the same Set key. That's acceptable here: a baseline
 * non-empty on those tables can only come from a windowed feed shipping a
 * dangling row (an un-upgraded or dependency-incomplete server) -- that
 * fails deferred enforcement at COMMIT regardless of what this pragma saw
 * mid-transaction (`isFkFailure`). It cannot arise on the reset path: that
 * path's snapshot always ships the whole graph, so every ref's target page
 * is in the same payload -- there is nothing left for this collapse to
 * hide.
 *
 * Deliberately unscoped, and the slow path only (replayPending reaches it for a
 * batch targetedFkHit flagged). Narrowing it to `foreign_key_check(blocks)`
 * looks like a free win but is not: `blocks`, `refs` and `block_refs` all bear
 * FKs, so a correct scoped check must run all three, and the unscoped pragma
 * already visits only FK-bearing tables -- measured at 1 000/5 000/20 000
 * blocks, whole-database (0.32/1.72/7.54 ms) equals the sum of the three scoped
 * checks (0.32/1.72/7.41 ms) within noise. Scoping to `blocks` alone would drop
 * exactly the two tables the paragraph above is about. */
const fkViolations = (db: ReplicaDb): Set<string> =>
  new Set(foreignKeyViolations(db));

const addsFkViolation = (before: Set<string>, after: Set<string>): boolean => {
  for (const v of after) if (!before.has(v)) return true;
  return false;
};

/** SQLite reports a deferred violation only at COMMIT, as SQLITE_CONSTRAINT_
 * FOREIGNKEY (787). Matched on the message because the wrapper surfaces the
 * engine's error object unchanged. */
const isFkFailure = (e: unknown): boolean => {
  const message = String(e); // "SQLite3Error: ... 787: FOREIGN KEY constraint failed"
  return /FOREIGN KEY constraint failed/i.test(message)
      || /\bresult code 787\b/.test(message);
};

/** `droppable`: the pending rows the pull read when it named its pending
 * batches to the server. Only those may be dropped as already applied; when
 * omitted, any row the feed names may be. */
export function applyChanges(db: ReplicaDb, feed: Changes,
                             nowMs: number = Date.now(),
                             { droppable }: { droppable?: readonly PendingRowId[] } = {},
): ApplyResult {
  if (feed.reset || feed.generation !== getMeta(db, "generation")) {
    // cursor from another life: a reset request, or a rebuilt database
    // whose journal restarted. Never apply mid-journal rows.
    return { status: "needs-bootstrap" };
  }
  let dropped: DroppedBatch[];
  try {
    dropped = applyWindow(db, feed, nowMs, droppable);
  } catch (e) {
    if (e instanceof StaleTitleHolderError) {
      // A local row still holds a title this window handed to another id,
      // and nothing in the window retitles or deletes it. The server cannot
      // hold two rows with one title, so either the replica's picture of
      // that row is stale (its change was in a window already applied) or
      // its retitle lies past this window's end. No later window is
      // guaranteed to correct the first; a snapshot corrects both. Rebuild.
      console.warn("applyChanges: stale title holder, rebootstrapping", e);
      return { status: "needs-bootstrap" };
    }
    if (!isFkFailure(e)) throw e;
    // The window depends on rows it never shipped (an un-upgraded server, or
    // one that predates the parent-completion fix). The transaction rolled
    // back, cursor included, so retrying the pull would refetch this same
    // window forever. Bootstrap past it instead.
    //
    // Narrowing this catch to "a COMMIT-time deferred FK failure, and
    // nothing else" depends on `PRAGMA defer_foreign_keys = ON` being the
    // very first statement applyWindow's transaction runs: with nothing
    // ahead of it to enforce FKs immediately, no statement in the body can
    // raise 787 -- only the COMMIT can. Moving that pragma out of first
    // place would let an in-body statement throw the same error this catch
    // assumes only COMMIT can produce.
    console.warn(
      "applyChanges: window failed its deferred FK check, rebootstrapping",
      e);
    return { status: "needs-bootstrap" };
  }
  return dropped.length > 0
    ? { status: "applied", cursor: feed.next_since, dropped }
    : { status: "applied", cursor: feed.next_since };
}

/** Thrown inside the window transaction (so it rolls back) when a parked
 * title (see parkTakenTitles) is still parked after every upsert ran. */
class StaleTitleHolderError extends Error {
  constructor(table: string, ids: number[]) {
    super(`${table} rows ${ids.join(",")} hold titles this window gave to` +
          " other ids and are neither retitled nor tombstoned in it");
    this.name = "StaleTitleHolderError";
  }
}

/** The placeholder a parked row carries. Nothing rejects U+0001 in a title
 * (the normalizers only touch whitespace controls), so this is a title no
 * user would type rather than one the server cannot hold; a real title of
 * exactly this shape would collide, and that is accepted. Parked rows exist
 * only inside the window transaction -- either their own upsert overwrites
 * the title, or the transaction rolls back (StaleTitleHolderError). U+0001,
 * not NUL: SQLite's string functions treat an embedded NUL as a terminator.
 * Its own type, never a CanonicalTitle: it is no title the server holds, so
 * no row read that types `title` canonical may run while one is parked. */
export type ParkedTitle = string & { readonly __brand: "ParkedTitle" };

const parkedTitle = (id: PageId | SidebarEntryId): ParkedTitle =>
  `parked:${String(id)}` as ParkedTitle;

/** Ties an id type to its own table, so a pages call and a sidebar call
 * below can't take each other's table literal: `Id` is inferred from the
 * `incoming`/`parked` rows, and the conditional type then checks `table`
 * against it, where a plain `"pages" | "sidebar_entries"` union could not. */
type TitledTableFor<Id extends PageId | SidebarEntryId> =
  Id extends PageId ? "pages" : "sidebar_entries";

/** `pages.title` and `sidebar_entries.title` are UNIQUE, and a window is a
 * set of CURRENT rows: it can carry two rows that traded titles, or a tombstone
 * for the row that used to own a title beside the row that took it over. Page
 * and sidebar tombstones are applied before upserts (applyWindow), which covers
 * the second shape; this covers the first. For each incoming row, any OTHER
 * positive-id local row holding its title is moved to a placeholder first, so
 * the upsert lands, and the holder's own upsert (later in the same window)
 * restores its real title. Negative ids are offline-created pages, which
 * reconcilePage remaps rather than retitles. Rows still parked once every
 * upsert has run are not a swap -- see the check in applyWindow. */
export function parkTakenTitles(
    db: ReplicaDb, table: "pages",
    incoming: readonly { id: PageId; title: CanonicalTitle }[]): PageId[];
export function parkTakenTitles(
    db: ReplicaDb, table: "sidebar_entries",
    incoming: readonly { id: SidebarEntryId; title: CanonicalTitle }[],
): SidebarEntryId[];
export function parkTakenTitles(
    db: ReplicaDb, table: "pages" | "sidebar_entries",
    incoming: readonly { id: PageId | SidebarEntryId; title: CanonicalTitle }[],
): (PageId | SidebarEntryId)[] {
  const parked: (PageId | SidebarEntryId)[] = [];
  for (const row of incoming) {
    const params = [row.title, row.id];
    const where = " WHERE title = ? AND id != ? AND id >= 0";
    const holders: (PageId | SidebarEntryId)[] = table === "pages"
      ? db.select(`SELECT id AS page_id FROM pages${where}`, ["page_id"], params)
        .map((h) => h.page_id)
      : db.select(
        `SELECT id AS sidebar_entry_id FROM sidebar_entries${where}`,
        ["sidebar_entry_id"], params).map((h) => h.sidebar_entry_id);
    for (const holder of holders) {
      db.exec(`UPDATE ${table} SET title = ? WHERE id = ?`,
              [parkedTitle(holder), holder]);
      parked.push(holder);
    }
  }
  return parked;
}

export function assertNoParkedTitles<Id extends PageId | SidebarEntryId>(
    db: ReplicaDb, table: TitledTableFor<Id>, parked: readonly Id[]): void {
  const still = parked.filter((id) => db.select(
    `SELECT 1 AS n FROM ${table} WHERE id = ? AND title = ?`, ["n"],
    [id, parkedTitle(id)]).length > 0);
  if (still.length > 0) throw new StaleTitleHolderError(table, still);
}

/** Deletes one tombstone's row; its FK cascades take what hangs off it. */
function applyTombstone(db: ReplicaDb, tomb: TombstoneId): void {
  if (tomb.kind === "block") {
    db.exec("DELETE FROM blocks WHERE uid = ?", [tomb.id]);
  } else if (tomb.kind === "page") {
    db.exec("DELETE FROM pages WHERE id = ?", [tomb.id]);
  } else {
    db.exec("DELETE FROM sidebar_entries WHERE id = ?", [tomb.id]);
  }
}

/** The wire tombstones this build understands. A kind it doesn't know (an
 * older replica meeting a kind a newer server added) is skipped, never
 * treated as a sidebar delete, which would destroy an unrelated row;
 * tombstoneIdOfWire's exhaustive switch makes a new EntityKind a compile
 * error there. */
function knownTombstones(tombs: readonly SyncTombstone[]): TombstoneId[] {
  return tombs.flatMap((tomb) => {
    const id = tombstoneIdOfWire(tomb);
    if (id === null) {
      console.warn("applyWindow: unknown tombstone kind, skipping", tomb.kind);
      return [];
    }
    return [id];
  });
}

/** The sync_client_meta key holding the block tombstones a catch-up has
 * received short of the journal head and not yet applied (applyWindow), as
 * JSON `{cursor, uids}`: `cursor` is the next_since the same transaction
 * stored as the cursor. */
const DEFERRED_BLOCK_TOMBSTONES = "deferred_block_tombstones";

/** The uids a stored record still owes, or none when it is absent or void:
 * a record whose cursor is not the stored cursor was outrun by code that
 * advanced the cursor without this rule. */
function recordedBlockTombstones(recorded: string | null,
                                 cursor: string | null): BlockUid[] {
  if (recorded === null) return [];
  const rec = JSON.parse(recorded) as Record<string, unknown>;
  if (cursor === null || String(rec.cursor) !== cursor) return [];
  if (!Array.isArray(rec.uids)) return [];
  return rec.uids.flatMap((u: unknown) => {
    const tomb = typeof u === "string" ? parseTombstoneId("block", u) : null;
    if (tomb?.kind === "block") return [tomb.id];
    console.warn("applyWindow: dropping a malformed deferred block tombstone", u);
    return [];
  });
}

/** The block tombstones still owed after a window: those recorded by
 * earlier windows, less any block this window ships live (a uid an undo
 * recreated after its tombstone was read), then this window's, once each,
 * in order. */
function owedBlockTombstones(earlier: readonly BlockUid[],
                             shipped: readonly SyncBlock[],
                             tombstoned: readonly BlockUid[]): BlockUid[] {
  const live = new Set(shipped.map((b) => b.uid));
  return [...new Set([...earlier.filter((u) => !live.has(u)), ...tombstoned])];
}

/** Order inside the window transaction: dropping the pending rows the
 * window names as applied, then the rewind of every batch still pending,
 * then the replay of the named ones that this took off too (freezeApplied),
 * then page and sidebar tombstones, pages and blocks, then dropping the
 * acked batches' log records on every row the window ships or owes a
 * tombstone, then (at the journal head only, below) block tombstones and
 * the rewind of every record left, then sidebar upserts, then the replay of
 * the pending batches as a first apply, then (at the head only) dropping
 * the local pages nothing keeps (dropStrandedLocalPages). Deferred FKs make
 * the order irrelevant for referential integrity; the UNIQUE titles, the
 * local cascades and the log fix it.
 *
 * The pending rewind runs before any of the window's writes, so the
 * server's rows land on a replica holding no pending effect and win with no
 * override logic; the replay then builds each batch on them exactly as its
 * enqueue built it on the rows it saw. dropAppliedPending precedes it, so a
 * batch this window names is rewound as acked and not replayed over its own
 * echo. freezeApplied precedes the window's writes, so a row this window
 * ships wins over the batch, as over any acked one.
 *
 * An acked batch's records are frozen: its pending row is gone, but the
 * window holding its commit's journal rows may not have arrived. Each
 * window drops those on the rows it ships or owes a tombstone (its own or
 * one an earlier window deferred), since the server's row is now the base;
 * a deferred tombstone counts because the block stayed until now, so a
 * delete made between the windows may have recorded it after its own
 * window's drop. The window at the head is sure to have applied every
 * journal row of an acked commit (the worker refuses a window whose
 * latest_seq is short of an acked seq it holds: pendingGuard.ts), so it
 * rewinds every record that remains
 * (the rows the server never re-ships). That rewind follows the upserts and
 * the drop: a block an acked batch created and this window ships keeps its
 * row, and with it the server rows earlier windows shipped under it, and a
 * block an acked delete cascaded past is restored under the parent this
 * window shipped. dropStrandedLocalPages waits for the head too: short of
 * it a frozen record may still put a block back on a local page, and the
 * server's page for an acked create_page may ship in a later window than
 * the one carrying the ack.
 *
 * Page and sidebar tombstones lead the window's writes. A row that gave a
 * title up by being deleted must be gone before the row that took the
 * title arrives. A page id the server deleted and reused inside the window
 * arrives as both a tombstone and a live row: the tombstone's cascade
 * clears the old page's blocks and every ref to the id, and the server
 * ships every current block on or referencing that page in the same
 * window, so every block the server still has there is back by COMMIT. A
 * page cascade never removes a block the server kept for good: a block
 * leaves a page only by a write to its own row (every block of a moved
 * subtree gets the new page_id), so the block upserts that follow bring it
 * back. A block an earlier window hydrated onto the page, and which has
 * left it since, returns with its own later journal row.
 *
 * Block tombstones apply only in the window that reaches the journal head
 * (`next_since >= latest_seq`, pullLoop's own test for done), after its
 * upserts. A window short of the head records its block tombstones in
 * sync_client_meta instead, in the transaction that advances the cursor, so
 * a restart mid-catch-up cannot leave the cursor past a tombstone nobody
 * applied; the window at the head applies every recorded one with its own.
 * The record carries that cursor because a build without this rule (an old
 * tab on the same replica, a rollback) may advance the cursor past it, or
 * consume a recorded uid's live re-creation, without clearing it; a record
 * whose cursor is not the stored one is void, since that build applied block
 * tombstones per window itself.
 * The cascade must not reach a block the server kept. A kept block may be a
 * descendant that moved along with a moved-out ancestor: its own row never
 * changed, so only the ancestor's row ships, and nothing would re-ship it
 * once the cascade had taken it. Cascading per window fails when that
 * ancestor is itself deleted in a later window: its move row ships nothing
 * (it is absent now), so the earlier window's cascade would run over the
 * replica's stale subtree. Once the pending rewind and the head window's
 * upserts have run, every block the server still has is placed either by
 * its own shipped row or under an unchanged parent chain of blocks the
 * server also still has, so none sits under a deleted block, and the
 * cascade over that tree is the one-window case. A pending op that put a
 * block under a deleted one, or created one there, was rewound first; its
 * replay then skips the op, as the server does. An acked op that did so
 * has had its echo by the head: the server journals a skipped move's
 * subtree live. A recorded block a later window ships live (an
 * undo recreated it after its tombstone was read) is dropped from the
 * record. A uid only ever names one block, and a block present at read time
 * ships live, so no block is both tombstoned and shipped live in one
 * window. */
function applyWindow(db: ReplicaDb, feed: Changes, nowMs: number,
                     droppable?: readonly PendingRowId[]): DroppedBatch[] {
  return db.transaction(() => {
    db.exec("PRAGMA defer_foreign_keys = ON");
    const recorded = getMeta(db, DEFERRED_BLOCK_TOMBSTONES);
    const cursor = getMeta(db, "cursor");
    const tombs = knownTombstones(feed.tombstones);
    const owed = owedBlockTombstones(
      recordedBlockTombstones(recorded, cursor), feed.blocks,
      tombs.flatMap((tm) => tm.kind === "block" ? [tm.id] : []));
    const atHead = feed.next_since >= feed.latest_seq;
    const { dropped, toReplay } = dropAppliedPending(
      db, feed.applied_batches, droppable, atHead ? undefined : Number(cursor ?? 0));
    const freed = rewind(db, "pending");
    freezeApplied(db, dropped, toReplay, nowMs, freed);
    for (const tomb of tombs) {
      if (tomb.kind !== "block") applyTombstone(db, tomb);
    }
    const parkedPages = parkTakenTitles(db, "pages", feed.pages);
    for (const p of feed.pages) {
      reconcilePage(db, p); // offline-created page? remap its rows first
      upsertPage(db, p);
    }
    assertNoParkedTitles(db, "pages", parkedPages);
    for (const b of feed.blocks) upsertBlock(db, b);
    dropWindowRecords(db, { uids: [...feed.blocks.map((b) => b.uid), ...owed],
                            pageIds: feed.pages.map((p) => p.id) });
    if (atHead) {
      for (const id of owed) applyTombstone(db, { kind: "block", id });
      // only acked batches' records remain: the pending ones were rewound
      for (const [title, id] of rewind(db, "all")) freed.set(title, id);
    }
    const parkedSidebar = parkTakenTitles(db, "sidebar_entries", feed.sidebar);
    for (const s of feed.sidebar) {
      db.exec(
        "INSERT INTO sidebar_entries(id, title, order_idx) VALUES (?,?,?)" +
        " ON CONFLICT(id) DO UPDATE SET title = excluded.title," +
        " order_idx = excluded.order_idx",
        [s.id, s.title, s.order_idx]);
    }
    assertNoParkedTitles(db, "sidebar_entries", parkedSidebar);
    setMeta(db, "cursor", String(feed.next_since));
    if (!atHead && owed.length > 0) {
      setMeta(db, DEFERRED_BLOCK_TOMBSTONES,
              JSON.stringify({ cursor: feed.next_since, uids: owed }));
    } else if (recorded !== null) {
      deleteMeta(db, DEFERRED_BLOCK_TOMBSTONES);
    }
    setPlainSpaceTitleCanonicalization(
      db, feed.plain_space_title_canonicalization);
    reconcileActivationPageTitles(db);
    replayPending(db, nowMs, freed);
    if (atHead) dropStrandedLocalPages(db, nowMs);
    return dropped;
  });
}
