// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BatchId, BlockUid, RawTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { LocalOpError } from "./localOps";
import * as queue from "./queue";
import { type DurablePendingRow, allBatches, deleteBatch, enqueueBatch, markPoisoned, nextBatch,
         pendingCount } from "./queue";
import { sha256Hex } from "./sha256";
import { subtreeHash } from "./subtreeHash";
import { openTestDb, type TestDb } from "./testDb";
import { setMeta } from "./meta";
import { batchIdOf, orderIdxOf, pendingRowIdOf, shaOf, uidOf, rawTitleOf } from "../test-helpers";

// Every test here picks an arbitrary batch-id string, same shape as the
// production mint; this mints the brand once rather than at every call.
const bid = (s: string): BatchId => batchIdOf(s);

// Hashes a caller supplies; the queue keeps them as sent.
const SNAPSHOT_HASH = shaOf("ab".repeat(32));
const CALLER_HASH = shaOf("feedface".repeat(8));

let t: TestDb;
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => {
  t?.close();
  t = await openTestDb();
  t.db.exec("INSERT INTO pages(id, title) VALUES (1, 'AI')");
  t.db.exec(
    "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text)" +
    " VALUES ('uid_q1', 1, NULL, 0, 'original text')");
});

const durableAndOptimisticState = () => ({
  pending: t.db.select(
    "SELECT id AS pending_row_id, batch_id, ops_json, poisoned, error AS pending_error"
    + " FROM pending_ops ORDER BY id", ["pending_row_id", "batch_id", "ops_json", "poisoned", "pending_error"]),
  pages: t.db.select(
    "SELECT id AS page_id, title, created_at, updated_at FROM pages ORDER BY id",
      ["page_id", "title", "created_at", "updated_at"]),
  blocks: t.db.select(
    "SELECT * FROM blocks ORDER BY uid",
      ["page_id", "uid", "text", "parent_uid", "order_idx", "created_at", "updated_at", "heading", "view_type",
       "collapsed"]),
  refs: t.db.select(
    "SELECT src_block_uid, target_page_id, kind AS ref_kind FROM refs"
    + " ORDER BY src_block_uid, target_page_id, kind", ["src_block_uid", "target_page_id", "ref_kind"]),
  sidebar: t.db.select(
    "SELECT id AS sidebar_entry_id, title, order_idx AS sidebar_order_idx"
    + " FROM sidebar_entries ORDER BY id", ["sidebar_entry_id", "title", "sidebar_order_idx"]),
  metadata: t.db.select(
    "SELECT key AS client_meta_key, value AS client_meta_value FROM sync_client_meta"
    + " ORDER BY key", ["client_meta_key", "client_meta_value"]),
});

describe("enqueueBatch", () => {
  test("an op whose optimistic apply throws after its shift leaves no record", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    t.db.exec(
      "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text)" +
      " VALUES ('uid_q2', 1, NULL, 1, 'at the slot')," +
      " ('uid_q3', 1, NULL, 2, 'reused uid')");
    enqueueBatch(t.db, [
      { op: "create", uid: uidOf("uid_q3"), page_title: rawTitleOf("AI"), parent_uid: null,
        order_idx: orderIdxOf(1), text: "dup" },
    ], 99, bid("batch-dup"));
    expect(warn).toHaveBeenCalledWith(
      "sqlite3_step() rc=", 1555, "SQLITE_CONSTRAINT_PRIMARYKEY", "SQL =",
      expect.stringContaining("INSERT INTO blocks"));
    expect(t.db.select(
      "SELECT batch_id, kind AS replay_kind, key AS replay_key FROM replay_log",
        ["batch_id", "replay_kind", "replay_key"])).toEqual([]);
    expect(t.db.select("SELECT batch_id FROM pending_ops", ["batch_id"]))
      .toEqual([{ batch_id: "batch-dup" }]);
  });

  test("records the batch's enqueue time, which a later enqueue of the same id keeps", () => {
    const op = { op: "set_collapsed" as const, uid: uidOf("uid_q1"), collapsed: true };
    enqueueBatch(t.db, [op], 99, bid("batch-a"));
    enqueueBatch(t.db, [op], 150, bid("batch-a"));
    expect(t.db.select("SELECT batch_id, enqueued_ms FROM replay_batches", ["batch_id", "enqueued_ms"]))
      .toEqual([{ batch_id: "batch-a", enqueued_ms: 99 }]);
  });

  const invalidOps: [string, BlockOp, string, RawTitle][] = [
    ["explicit page title", { op: "create_page", page_title: rawTitleOf("Queue #Bad") },
      "page_title", rawTitleOf("Queue #Bad")],
    ["extracted reference", { op: "update_text", uid: uidOf("uid_q1"),
      text: "[[Queue #Bad Ref]]" }, "reference", rawTitleOf("Queue #Bad Ref")],
  ];
  test.each(invalidOps)("refuses a full batch atomically for a later forbidden %s",
    (_name, invalidOp, source, title: RawTitle) => {
      const before = durableAndOptimisticState();
      let thrown: unknown;

      try {
        enqueueBatch(t.db, [
          { op: "update_text", uid: uidOf("uid_q1"), text: "would partially apply" },
          invalidOp,
        ], 99, bid("batch-invalid"));
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(LocalOpError);
      expect(thrown).toMatchObject({ opIndex: 1, source, title, rejected: true });
      expect(durableAndOptimisticState()).toEqual(before);
      expect(pendingCount(t.db)).toBe(0);
    });

  test("persists wire JSON with batch_id and captures base_text_hash", () => {
    const res = enqueueBatch(t.db, [
      { op: "update_text", uid: uidOf("uid_q1"), text: "edited once" },
    ], 99, bid("batch-aaaa"));
    expect(res.pending).toBe(1);
    const row = (t.db.select(
      "SELECT batch_id, ops_json FROM pending_ops", ["batch_id", "ops_json"]))[0];
    expect(row.batch_id).toBe(bid("batch-aaaa"));
    const ops = JSON.parse(row.ops_json) as Record<string, unknown>[];
    expect(ops[0].base_text_hash).toBe(sha256Hex("original text"));
    // optimistic apply happened
    expect(t.db.select("SELECT text FROM blocks WHERE uid='uid_q1'", ["text"]))
      .toEqual([{ text: "edited once" }]);
  });

  test("preserves an explicit base_text_hash", () => {
    enqueueBatch(t.db, [{
      op: "update_text",
      uid: uidOf("uid_q1"),
      text: "linked snapshot",
      base_text_hash: SNAPSHOT_HASH,
    }], 99, bid("batch-explicit"));

    const ops = JSON.parse((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];
    expect(ops[0].base_text_hash).toBe(SNAPSHOT_HASH);
    expect(t.db.select("SELECT text FROM blocks WHERE uid='uid_q1'", ["text"]))
      .toEqual([{ text: "linked snapshot" }]);
  });

  test("persists even when optimistic apply cannot (un-hydrated blocks)", () => {
    // during the bootstrap window the user edits server-rendered blocks the
    // replica hasn't hydrated yet: the local apply is best-effort, but the
    // batch MUST persist — dropping it loses the edit
    const res = enqueueBatch(t.db, [
      { op: "update_text", uid: uidOf("uid_ghost"), text: "edited before hydration" },
      { op: "create", uid: uidOf("uid_orphan"), page_title: rawTitleOf("AI"),
        parent_uid: uidOf("uid_ghost2"), order_idx: orderIdxOf(0), text: "child of a ghost" },
      { op: "update_text", uid: uidOf("uid_q1"), text: "this one applies" },
    ], 99, bid("batch-ghost"));
    expect(res.pending).toBe(1);
    const batch = nextBatch(t.db)!;
    expect(batch.ops).toHaveLength(3);
    // the un-hydrated update carries no base hash: plain LWW at the server
    const first = batch.ops[0];
    expect(first.op === "update_text" ? first.base_text_hash : "not an update_text").toBeUndefined();
    // the appliable op in the same batch still applied locally
    expect(t.db.select("SELECT text FROM blocks WHERE uid='uid_q1'", ["text"]))
      .toEqual([{ text: "this one applies" }]);
    // the skipped ops left no partial rows behind
    expect(t.db.select("SELECT uid FROM blocks WHERE uid='uid_orphan'", ["uid"]))
      .toEqual([]);
  });

  test("chained edits hash against the previous local text, not the base", () => {
    enqueueBatch(t.db, [
      { op: "update_text", uid: uidOf("uid_q1"), text: "v2" },
      { op: "update_text", uid: uidOf("uid_q1"), text: "v3" },
    ], 99, bid("batch-bbbb"));
    const ops = JSON.parse((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];
    expect(ops[0].base_text_hash).toBe(sha256Hex("original text"));
    expect(ops[1].base_text_hash).toBe(sha256Hex("v2"));
  });

  test("update of a block created in the same batch carries no base hash", () => {
    enqueueBatch(t.db, [
      { op: "create", uid: uidOf("uid_q2"), page_title: rawTitleOf("AI"), parent_uid: null,
        order_idx: orderIdxOf(1), text: "brand new" },
      { op: "update_text", uid: uidOf("uid_q2"), text: "edited new" },
    ], 99, bid("batch-cccc"));
    const ops = JSON.parse((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];
    expect(ops[1].base_text_hash).toBe(sha256Hex("brand new"));
  });

  test("empty ops enqueue nothing", () => {
    expect(enqueueBatch(t.db, [], 99, bid("batch-dddd")).pending).toBe(0);
    expect(pendingCount(t.db)).toBe(0);
  });

  test("enqueueBatch fills page_title from the replica when absent", () => {
    enqueueBatch(t.db, [
      { op: "update_text", uid: uidOf("uid_q1"), text: "edited once" },
    ], 99, bid("batch-title"));
    const ops = JSON.parse((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];
    expect(ops[0].page_title).toBe("AI");
  });

  test("leaves an unknown block's op without a page_title", () => {
    enqueueBatch(t.db, [
      { op: "update_text", uid: uidOf("uid_ghost"), text: "edited before hydration" },
    ], 99, bid("batch-title-ghost"));
    const ops = JSON.parse((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];
    expect(ops[0].page_title).toBeUndefined();
  });

  test("preserves an explicit page_title", () => {
    enqueueBatch(t.db, [{
      op: "update_text", uid: uidOf("uid_q1"), text: "edited",
      page_title: rawTitleOf("Explicit Page"),
    }], 99, bid("batch-title-explicit"));
    const ops = JSON.parse((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];
    expect(ops[0].page_title).toBe("Explicit Page");
  });

  test("a caller-hashed op is persisted unchanged", () => {
    // The fill adds only what the caller left out, so an op that already
    // carries base_text_hash is stored byte for byte. The lane copy a lost
    // enqueue reply leaves need not match the stored one: the server's
    // replay hash ignores base_text_hash and page_title on update_text.
    const ops: BlockOp[] = [{
      op: "update_text", uid: uidOf("uid_q1"), text: "linked",
      base_text_hash: sha256Hex("original text"),
    }];
    enqueueBatch(t.db, ops, 99, bid("batch-lane-copy"));
    expect((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json)
      .toBe(JSON.stringify(ops));
  });
});

describe("enqueueBatch on delete", () => {
  const seedSubtree = () => {
    // uid_r -> uid_c1 -> uid_g, and uid_r -> uid_c2
    t.db.exec(
      "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text) VALUES" +
      " ('tuid-r', 1, NULL, 1, 'root')," +
      " ('uid_c1', 1, 'tuid-r', 0, 'child one')," +
      " ('tuid-g', 1, 'uid_c1', 0, 'grandchild')," +
      " ('uid_c2', 1, 'tuid-r', 1, '')");
  };
  const storedOps = () => JSON.parse((t.db.select(
    "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json) as Record<string, unknown>[];

  test("fills a delete's subtree hash from the replica before the optimistic apply", () => {
    seedSubtree();
    enqueueBatch(t.db, [{ op: "delete", uid: uidOf("tuid-r") }], 99, bid("batch-del"));
    expect(storedOps()[0].base_subtree_hash).toBe(subtreeHash([
      ["tuid-r", "root"], ["uid_c1", "child one"], ["tuid-g", "grandchild"],
      ["uid_c2", ""],
    ]));
    // the optimistic apply still removed the whole subtree after the capture
    expect(t.db.select("SELECT uid FROM blocks ORDER BY uid", ["uid"]))
      .toEqual([{ uid: "uid_q1" }]);
  });

  test("a parent delete after its child's delete hashes what the child's delete left", () => {
    seedSubtree();
    enqueueBatch(t.db, [
      { op: "delete", uid: uidOf("uid_c1") },
      { op: "delete", uid: uidOf("tuid-r") },
    ], 99, bid("batch-del-chain"));
    const ops = storedOps();
    expect(ops[0].base_subtree_hash).toBe(subtreeHash([
      ["uid_c1", "child one"], ["tuid-g", "grandchild"]]));
    expect(ops[1].base_subtree_hash).toBe(subtreeHash([
      ["tuid-r", "root"], ["uid_c2", ""]]));
  });

  test("stores a caller-hashed delete as sent", () => {
    seedSubtree();
    const ops: BlockOp[] = [
      { op: "delete", uid: uidOf("tuid-r"), base_subtree_hash: CALLER_HASH },
    ];
    enqueueBatch(t.db, ops, 99, bid("batch-del-hashed"));
    expect((t.db.select(
      "SELECT ops_json FROM pending_ops", ["ops_json"]))[0].ops_json)
      .toBe(JSON.stringify(ops));
  });

  test("leaves a replay's delete, which the server judges, unhashed", () => {
    seedSubtree();
    const ops: BlockOp[] = [
      { op: "delete", uid: uidOf("tuid-r"), copy_unless: "made_here" }];
    enqueueBatch(t.db, ops, 99, bid("batch-del-replay"));
    expect(storedOps()).toEqual(ops);
  });

  test("leaves a delete of a block the replica lacks unhashed", () => {
    enqueueBatch(t.db, [{ op: "delete", uid: uidOf("uid_ghost") }], 99, bid("batch-del-ghost"));
    expect(storedOps()[0]).not.toHaveProperty("base_subtree_hash");
  });

  test("a parent cycle in corrupted rows ends the subtree walk", () => {
    // The visited-path guard: a proper tree never revisits a uid, so this
    // only fires on already-corrupted data, which must not hang the enqueue.
    t.db.exec(
      "INSERT INTO blocks(uid, page_id, parent_uid, order_idx, text) VALUES" +
      " ('tuid-x', 1, 'tuid-y', 0, 'x'), ('tuid-y', 1, 'tuid-x', 0, 'y')");
    enqueueBatch(t.db, [{ op: "delete", uid: uidOf("tuid-x") }], 99, bid("batch-del-cycle"));
    expect(storedOps()[0].base_subtree_hash).toBe(subtreeHash([
      ["tuid-x", "x"], ["tuid-y", "y"]]));
  });
});

describe("queue reads and lifecycle", () => {
  test("nextBatch is oldest-first and skips poisoned rows", () => {
    enqueueBatch(t.db, [{ op: "set_collapsed", uid: uidOf("uid_q1"), collapsed: true }],
                 99, bid("batch-1"));
    enqueueBatch(t.db, [{ op: "set_heading", uid: uidOf("uid_q1"), heading: 1 }],
                 99, bid("batch-2"));
    expect(nextBatch(t.db)?.batch_id).toBe(bid("batch-1"));
    const first = nextBatch(t.db)!;
    markPoisoned(t.db, first.id, "400: bad op", first.batch_id);
    expect(nextBatch(t.db)?.batch_id).toBe(bid("batch-2"));
    expect(pendingCount(t.db)).toBe(1); // poisoned rows don't count
    expect(allBatches(t.db).length).toBe(2); // ...but recovery still sees them
    expect(allBatches(t.db)[0].poisoned).toBe(true);
  });

  test("deleteBatch removes the row its id and batch id both match", () => {
    enqueueBatch(t.db, [{ op: "delete", uid: uidOf("uid_q1") }], 99, bid("batch-1"));
    const b = nextBatch(t.db)!;
    expect(deleteBatch(t.db, b.id, b.batch_id)).toBe(true);
    expect(nextBatch(t.db)).toBeNull();
  });

  test("deleteBatch leaves a row whose batch id differs", () => {
    enqueueBatch(t.db, [{ op: "delete", uid: uidOf("uid_q1") }], 99, bid("batch-1"));
    const b = nextBatch(t.db)!;
    expect(deleteBatch(t.db, b.id, bid("another-batch"))).toBe(false);
    expect(nextBatch(t.db)).toMatchObject({ id: b.id, batch_id: bid("batch-1") });
  });

  test("durable poison details can be discovered after startup", () => {
    enqueueBatch(t.db, [{ op: "update_text", uid: uidOf("uid_q1"), text: "bad" }],
                 99, bid("batch-rejected"));
    const rejected = nextBatch(t.db)!;
    markPoisoned(t.db, rejected.id, JSON.stringify({
      status: 422, message: "request failed: 422 /api/ops",
    }), bid("batch-rejected"));

    expect("poisonedBatches" in queue).toBe(true);
    const poisonedBatches = (queue as unknown as {
      poisonedBatches(db: typeof t.db): unknown[];
    }).poisonedBatches;
    expect(poisonedBatches(t.db)).toEqual([{
      id: rejected.id,
      batch_id: bid("batch-rejected"),
      ops: rejected.ops,
      status: 422,
      message: "request failed: 422 /api/ops",
    }]);

  });

  test("a poisoned row whose error is not the stored JSON reads as a generic rejection", () => {
    enqueueBatch(t.db, [{ op: "update_text", uid: uidOf("uid_q1"), text: "bad" }],
                 99, bid("batch-rejected"));
    const rejected = nextBatch(t.db)!;
    markPoisoned(t.db, rejected.id, "x", bid("batch-rejected"));
    const generic = { status: 400, message: "rejected batch from a previous session" };
    for (const error of [
      "request failed: 409 conflict",
      "ApiError: request failed: 409 /api/ops",
      "{not json",
      "null",
      "[]",
      JSON.stringify({ status: "422", message: "x" }),
      JSON.stringify({ status: 422 }),
      null,
    ]) {
      t.db.exec("UPDATE pending_ops SET error = ? WHERE id = ?", [error, rejected.id]);
      expect(queue.poisonedBatches(t.db)[0], String(error)).toMatchObject(generic);
    }
  });
});

describe("importPendingRows", () => {
  const readRows = () => t.db.select(
    "SELECT id AS pending_row_id, batch_id, ops_json, poisoned, error AS pending_error"
    + " FROM pending_ops ORDER BY id", ["pending_row_id", "batch_id", "ops_json", "poisoned", "pending_error"]);
  const asRead = (rows: DurablePendingRow[]) => rows.map((r) => ({
    pending_row_id: r.id, batch_id: r.batch_id, ops_json: r.ops_json,
    poisoned: r.poisoned, pending_error: r.error }));

  test("importPendingRows keeps ids verbatim and later enqueues number past them", () => {
    const rows = [
      { id: pendingRowIdOf(4), batch_id: bid("b4"),
        ops_json: JSON.stringify([{ op: "delete", uid: "uid_a" }]),
        poisoned: 1, error: "HTTP 400" },
      { id: pendingRowIdOf(7), batch_id: bid("b7"),
        ops_json: JSON.stringify([{ op: "delete", uid: "uid_b" }]),
        poisoned: 0, error: null },
    ];
    queue.importPendingRows(t.db, rows);
    expect(readRows()).toEqual(asRead(rows));
    enqueueBatch(t.db, [{ op: "delete", uid: uidOf("tuid-x") }], 10, bid("after"));
    expect(t.db.select(
      "SELECT id AS pending_row_id FROM pending_ops WHERE batch_id = 'after'", ["pending_row_id"]))
      .toEqual([{ pending_row_id: 8 }]);
  });

  test("importPendingRows ignores a row whose id is already present", () => {
    t.db.exec("INSERT INTO pending_ops(id, batch_id, ops_json) VALUES (1, 'kept', '[]')");
    queue.importPendingRows(t.db, [
      { id: pendingRowIdOf(1), batch_id: bid("other"), ops_json: "[]", poisoned: 0, error: null },
    ]);
    expect(t.db.select("SELECT batch_id FROM pending_ops WHERE id = 1", ["batch_id"]))
      .toEqual([{ batch_id: "kept" }]);
  });
});

describe("seen_seq", () => {
  const op: BlockOp = { op: "set_collapsed", uid: uidOf("uid_q1"), collapsed: true };

  test("a batch enqueued under a generation carries the cursor at enqueue", () => {
    setMeta(t.db, "generation", "g");
    setMeta(t.db, "cursor", "42");
    enqueueBatch(t.db, [op], 1, bid("b1"));
    setMeta(t.db, "cursor", "50");
    expect(nextBatch(t.db)?.seen_seq).toBe(42);
  });

  test("a batch enqueued with no generation carries no seen_seq", () => {
    setMeta(t.db, "cursor", "42");
    enqueueBatch(t.db, [op], 1, bid("b1"));
    expect(nextBatch(t.db)?.seen_seq).toBeUndefined();
  });

  test("deleteBatch removes the batch's first apply time, and no other's", () => {
    enqueueBatch(t.db, [{ op: "update_text", uid: uidOf("uid_q1"), text: "a" }], 7, bid("batch-gone"));
    enqueueBatch(t.db, [{ op: "update_text", uid: uidOf("uid_q1"), text: "b" }], 8, bid("batch-kept"));
    const batch = nextBatch(t.db)!;
    expect(deleteBatch(t.db, batch.id, batch.batch_id)).toBe(true);
    expect(t.db.select("SELECT batch_id, enqueued_ms FROM replay_batches", ["batch_id", "enqueued_ms"]))
      .toEqual([{ batch_id: "batch-kept", enqueued_ms: 8 }]);
  });

  test("deleteBatch removes the seen row with the batch", () => {
    setMeta(t.db, "generation", "g");
    enqueueBatch(t.db, [op], 1, bid("b1"));
    const batch = nextBatch(t.db)!;
    expect(deleteBatch(t.db, batch.id, batch.batch_id)).toBe(true);
    expect(t.db.select("SELECT * FROM pending_seen", ["batch_id", "seen_seq"])).toEqual([]);
  });

  test("allBatches reads only the stable columns", () => {
    setMeta(t.db, "generation", "g");
    enqueueBatch(t.db, [op], 1, bid("b1"));
    expect(Object.keys(allBatches(t.db)[0]).sort())
      .toEqual(["batch_id", "id", "ops", "poisoned"]);
  });
});

describe("enqueueBatch keeps the replica well-formed", () => {
  test("a lone surrogate is stored, applied and queued as U+FFFD", () => {
    enqueueBatch(t.db, [
      { op: "update_text", uid: uidOf("uid_q1"), text: "a\uD800b" },
      { op: "create", uid: uidOf("uid_q2"), page_title: rawTitleOf("New \uDC00"),
        parent_uid: null, order_idx: orderIdxOf(1), text: "\uDC00c" },
    ], 1000, bid("batch-odd"));
    const texts = t.db.select("SELECT uid, text FROM blocks ORDER BY uid", ["uid", "text"]);
    expect(texts).toEqual([{ uid: "uid_q1", text: "a\uFFFDb" },
                           { uid: "uid_q2", text: "\uFFFDc" }]);
    const titles = t.db.select("SELECT title FROM pages ORDER BY id", ["title"]);
    expect(titles.map((r) => r.title)).toContain("New \uFFFD");
    const [row] = t.db.select("SELECT ops_json FROM pending_ops", ["ops_json"]);
    expect(row.ops_json).not.toMatch(/\\ud[89a-f]/i);
    const ops = allBatches(t.db)[0].ops;
    expect(ops.map((o) => ("text" in o ? o.text : null))).toEqual(["a\uFFFDb", "\uFFFDc"]);
  });
});

describe("enqueueBatch refuses text past the limits, as the server does", () => {
  // runs that are no refs, so the title guard passes them
  const nest = (depth: number) =>
    "[[a//".repeat(depth) + "x" + "]]".repeat(depth);
  const createOf = (uid: BlockUid, text: string): BlockOp => ({
    op: "create", uid, page_title: rawTitleOf("AI"),
    parent_uid: null, order_idx: orderIdxOf(1), text,
  });
  const refusal = (ops: BlockOp[]): unknown => {
    try {
      enqueueBatch(t.db, ops, 99, bid("batch-limits"));
    } catch (error) {
      return error;
    }
    return undefined;
  };

  test("a create nested past the limit throws the server's reason and stores nothing", () => {
    const thrown = refusal([createOf(uidOf("uid_deep"), nest(33))]);
    expect(thrown).toBeInstanceOf(LocalOpError);
    expect(thrown).toMatchObject({
      message: "block uid_deep: [[ nested 33 levels deep is over the limit of 32" });
    expect(allBatches(t.db)).toEqual([]);
    expect(t.db.select("SELECT uid FROM blocks WHERE uid = 'uid_deep'", ["uid"]))
      .toEqual([]);
  });

  test("a later over-long update_text refuses the whole batch atomically", () => {
    const before = durableAndOptimisticState();
    const thrown = refusal([
      { op: "update_text", uid: uidOf("uid_q1"), text: "would partially apply" },
      { op: "update_text", uid: uidOf("uid_q1"), text: "x".repeat(1_000_001) },
    ]);
    expect(thrown).toBeInstanceOf(LocalOpError);
    expect(thrown).toMatchObject({
      message: "block uid_q1: text of 1000001 characters is over the limit of 1000000" });
    expect(durableAndOptimisticState()).toEqual(before);
  });

  test("text limits are judged before titles, in the server's order", () => {
    const thrown = refusal([
      { op: "create_page", page_title: rawTitleOf("Queue #Bad") },
      createOf(uidOf("uid_deep"), nest(33)),
    ]);
    expect(thrown).toMatchObject({
      message: "block uid_deep: [[ nested 33 levels deep is over the limit of 32" });
  });

  test("enqueueBatch refuses a create_page past the title cap and stores nothing", () => {
    const before = durableAndOptimisticState();
    const thrown = refusal([
      { op: "create_page", page_title: rawTitleOf("t".repeat(1001)) },
    ]);
    expect(thrown).toBeInstanceOf(LocalOpError);
    expect(thrown).toMatchObject({
      rejected: true, opIndex: 0, source: "page_title",
      message: "page_title title of 1001 characters is over the limit of 1000" });
    expect(durableAndOptimisticState()).toEqual(before);
    expect(pendingCount(t.db)).toBe(0);
  });

  test("text at the limits enqueues and applies", () => {
    enqueueBatch(t.db, [
      createOf(uidOf("uid_long"), "x".repeat(1_000_000)),
      createOf(uidOf("uid_nest"), nest(32)),
    ], 99, bid("batch-at-limits"));
    expect(allBatches(t.db)).toHaveLength(1);
    const stored = t.db.select(
      "SELECT uid, text FROM blocks WHERE uid IN ('uid_long', 'uid_nest')"
      + " ORDER BY uid", ["uid", "text"]);
    expect(stored.map((r) => r.uid)).toEqual(["uid_long", "uid_nest"]);
    expect(stored[0].text === "x".repeat(1_000_000)).toBe(true);
    expect(stored[1].text).toBe(nest(32));
  });
});
