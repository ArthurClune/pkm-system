// @vitest-environment node
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BatchId, BlockUid, SyncSeq } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { applyChanges, applySnapshot, type Changes } from "./apply";
import type { PutBackBatch, SeenAt } from "./client";
import type { ReplicaDb } from "./db";
import { getMeta, setMeta } from "./meta";
import { putBackBatches } from "./putBack";
import { allBatches, deleteBatch, enqueueBatch, markPoisoned, nextBatch,
         poisonedBatches, readPendingRows } from "./queue";
import { batchesArb, replicaStateArb, snapshotOf } from "./replayArbs";
import { failingOnce, openTestDb, type TestDb } from "./testDb";
import { batchIdOf, canonicalTitleOf, orderIdxOf, pageIdOf, rawTitleOf, seqOf,
         uidOf } from "../test-helpers";

const LINE = uidOf("tuid-line");
const OTHER = uidOf("tuid-other");
const CHILD = uidOf("tuid-child");
const NEW = uidOf("tuid-new");
const NOW = 5_000;

const SNAP = snapshotOf({
  pages: [{ id: pageIdOf(1), title: canonicalTitleOf("P"), created_at: 1, updated_at: 1 }],
  blocks: [{ uid: LINE, at: 0 }, { uid: OTHER, at: 1 },
           { uid: CHILD, at: 0, under: LINE }].map(({ uid, at, under }) => ({
    uid, page_id: pageIdOf(1), parent_uid: under ?? null, order_idx: orderIdxOf(at),
    text: `server ${at}`, heading: null, view_type: null, collapsed: 0,
    created_at: 1, updated_at: 1, refs: [],
  })),
}, 5);

let t: TestDb;
beforeEach(async () => {
  t = await openTestDb();
  applySnapshot(t.db, SNAP, 1);
});
afterEach(() => { t.close(); vi.restoreAllMocks(); });

const edit = (uid: BlockUid, text: string): BlockOp => ({ op: "update_text", uid, text });
const create = (uid: BlockUid, text: string, at = 0, under?: BlockUid): BlockOp => ({
  op: "create", uid, parent_uid: under ?? null, order_idx: orderIdxOf(at), text,
  page_title: rawTitleOf("P"),
});
const back = (id: string, ops: BlockOp[], seen: SeenAt | null = null): PutBackBatch =>
  ({ batchId: batchIdOf(id), ops, seen });
const store = (id: string, ops: BlockOp[], nowMs = 100, db: ReplicaDb = t.db) =>
  enqueueBatch(db, ops, nowMs, batchIdOf(id));
const rowOf = (id: string) =>
  readPendingRows(t.db).find((r) => r.batch_id === batchIdOf(id))!;

const headWindow = (over: Partial<Changes> = {}): Changes => ({
  reset: false, generation: "gen-1", plain_space_title_canonicalization: false,
  next_since: seqOf(9), latest_seq: seqOf(9), pages: [], blocks: [], sidebar: [],
  tombstones: [], ...over,
});

const queued = () => allBatches(t.db).map((b) => b.batch_id);
const textOf = (uid: BlockUid) =>
  t.db.select("SELECT text FROM blocks WHERE uid = ?", ["text"], [uid])[0]?.text;
/** Every row a put-back can write, but for page ids, which a mint picks. */
const graph = (db: ReplicaDb = t.db) => ({
  blocks: db.select(
    "SELECT b.uid, p.title, b.parent_uid, b.order_idx, b.text, b.heading," +
    " b.collapsed, b.view_type, b.updated_at FROM blocks b" +
    " JOIN pages p ON p.id = b.page_id ORDER BY b.uid",
    ["uid", "title", "parent_uid", "order_idx", "text", "heading", "collapsed",
     "view_type", "updated_at"]),
  pages: db.select("SELECT title, updated_at FROM pages ORDER BY title",
                   ["title", "updated_at"]),
  refs: db.select(
    "SELECT r.src_block_uid, p.title, r.kind AS ref_kind FROM refs r" +
    " JOIN pages p ON p.id = r.target_page_id ORDER BY 1, 2, 3",
    ["src_block_uid", "title", "ref_kind"]),
});
const everything = () => ({
  graph: graph(), rows: readPendingRows(t.db),
  seen: t.db.select("SELECT batch_id, seen_seq FROM pending_seen ORDER BY 1",
                    ["batch_id", "seen_seq"]),
  stamps: t.db.select("SELECT batch_id, enqueued_ms FROM replay_batches ORDER BY 1",
                      ["batch_id", "enqueued_ms"]),
  log: t.db.select("SELECT id AS replay_log_id, batch_id FROM replay_log" +
                   " ORDER BY id", ["replay_log_id", "batch_id"]),
});

describe("putBackBatches", () => {
  test("on an empty queue it stores the ops as given and shows their effect", () => {
    const ops: BlockOp[] = [edit(LINE, "typed"), { op: "delete", uid: OTHER }];

    putBackBatches(t.db, [back("a", ops)], NOW);

    expect(rowOf("a")).toMatchObject({
      ops_json: JSON.stringify(ops), poisoned: 0, error: null,
    });
    expect(textOf(LINE)).toBe("typed");
    expect(textOf(OTHER)).toBeUndefined();
  });

  test("a batch with a row keeps that row and is not applied again", () => {
    store("a", [create(NEW, "typed")]);
    store("b", [edit(NEW, "typed on")]);
    const before = everything();

    putBackBatches(t.db, [back("a", [create(NEW, "typed")])], NOW);

    expect(everything()).toEqual(before);
  });

  test("a create goes ahead of the stored edit of its block", () => {
    store("edit", [edit(NEW, "typed on")]);
    expect(textOf(NEW)).toBeUndefined();

    putBackBatches(t.db, [back("create", [create(NEW, "typed")]),
                          back("edit", [edit(NEW, "typed on")])], NOW);

    expect(queued()).toEqual(["create", "edit"]);
    expect(textOf(NEW)).toBe("typed on");
  });

  test("each missing batch goes before the stored row that follows it", () => {
    store("earlier", [edit(OTHER, "0")]);
    store("s1", [edit(LINE, "2")]);
    store("s2", [edit(LINE, "5")]);
    const earlier = rowOf("earlier");

    putBackBatches(t.db, [
      back("m1", [edit(LINE, "1")]), back("s1", []), back("m2", [edit(LINE, "3")]),
      back("m3", [edit(LINE, "4")]), back("s2", []), back("m4", [edit(LINE, "6")]),
    ], NOW);

    expect(queued()).toEqual(["earlier", "m1", "s1", "m2", "m3", "s2", "m4"]);
    expect(rowOf("earlier")).toEqual(earlier);
    expect(textOf(LINE)).toBe("6");
  });

  test("a stored batch that moved a line out of a deleted one is replayed", () => {
    store("s", [
      { op: "move", uid: CHILD, parent_uid: null, order_idx: orderIdxOf(0) },
      { op: "delete", uid: LINE },
    ]);

    putBackBatches(t.db, [back("m", [edit(CHILD, "typed")]), back("s", [])], NOW);

    expect(textOf(LINE)).toBeUndefined();
    expect(textOf(CHILD)).toBe("typed");
  });

  test("a moved row keeps its ops, cursor and stamp under a new id", () => {
    store("s", [edit(LINE, "stored")], 100);
    const { id: oldId, ...content } = rowOf("s");
    const { seen, stamps } = everything();

    putBackBatches(t.db, [back("m", [edit(OTHER, "typed")]), back("s", [])], NOW);

    const { id, ...moved } = rowOf("s");
    expect(moved).toEqual(content);
    expect(id).toBeGreaterThan(oldId);
    expect(id).toBeGreaterThan(rowOf("m").id);
    expect(everything().seen).toEqual(seen);
    expect(everything().stamps).toEqual([{ batch_id: "m", enqueued_ms: NOW }, ...stamps]);
  });

  test("a refused row keeps its error, and its text is not shown", () => {
    store("bad", [edit(LINE, "refused")]);
    store("good", [edit(OTHER, "kept")]);
    markPoisoned(t.db, rowOf("bad").id,
                 JSON.stringify({ status: 422, message: "no" }), batchIdOf("bad"));

    putBackBatches(t.db, [back("m", [create(NEW, "typed")]), back("bad", [])], NOW);

    expect(queued()).toEqual(["m", "bad", "good"]);
    expect(poisonedBatches(t.db)).toMatchObject([
      { batch_id: "bad", status: 422, message: "no" }]);
    expect(textOf(LINE)).toBe("server 0");
    expect(textOf(OTHER)).toBe("kept");
    expect(textOf(NEW)).toBe("typed");
  });

  test.each<[string, SeenAt | null, number | undefined]>([
    ["of this generation", { cursor: seqOf(3), generation: "gen-1" }, 3],
    ["of another generation", { cursor: seqOf(3), generation: "gen-0" }, undefined],
    ["not known", null, undefined],
  ])("a position %s", (_, seen, expected) => {
    putBackBatches(t.db, [back("a", [edit(LINE, "typed")], seen)], NOW);
    expect(nextBatch(t.db)?.seen_seq).toBe(expected);
  });

  test("a replica never bootstrapped keeps the batch and no position", async () => {
    t.close();
    t = await openTestDb();
    const ops = [edit(LINE, "typed")];

    putBackBatches(t.db, [
      back("a", ops, { cursor: seqOf(3), generation: "gen-1" })], NOW);

    expect(nextBatch(t.db)).toEqual({
      id: 1, batch_id: "a", ops, poisoned: false });
    applySnapshot(t.db, SNAP, NOW);
    expect(textOf(LINE)).toBe("typed");
  });

  test.each([
    ["taking out a row", /^DELETE FROM pending_ops/],
    ["storing a batch", /^INSERT INTO pending_ops/],
    ["the rewind", /^DELETE FROM replay_log/],
    ["the replay", /^SAVEPOINT replay_batch/],
  ])("a failure in %s leaves the queue and the rows as they were", (_, statement) => {
    store("s", [edit(LINE, "stored")]);
    const before = everything();
    const batches = [back("m", [edit(LINE, "typed")]), back("s", [])];

    expect(() => putBackBatches(
      failingOnce(t.db, statement, "disk I/O error"), batches, NOW)).toThrow("disk I/O error");

    expect(everything()).toEqual(before);
    putBackBatches(t.db, batches, NOW);
    expect(queued()).toEqual(["m", "s"]);
  });

  test("a second call changes nothing", () => {
    store("s", [edit(NEW, "typed on")]);
    const batches = [back("m", [create(NEW, "typed")]), back("s", []),
                     back("n", [edit(LINE, "last")])];
    putBackBatches(t.db, batches, NOW);
    const once = everything();

    putBackBatches(t.db, batches, NOW + 1);

    expect(everything()).toEqual(once);
  });

  // The reply to its enqueue was lost, so the page kept it in memory while
  // its row was sent and acked.
  test("a batch acked since the last window is not applied over itself", () => {
    const ops: BlockOp[] = [{ op: "move", uid: OTHER, parent_uid: null,
                              order_idx: orderIdxOf(0) }];
    store("a", ops, NOW);
    const before = graph();
    deleteBatch(t.db, rowOf("a").id, batchIdOf("a"));

    putBackBatches(t.db, [back("a", ops)], NOW);

    expect(queued()).toEqual([]);
    expect(graph()).toEqual(before);
  });

  // P3: with a head window that ships neither row, only the records say what
  // the lines were before the two batches.
  test("a batch acked before a later acked one is not stored again", () => {
    const ops = (text: string): BlockOp[] => [edit(LINE, text), {
      op: "move", uid: OTHER, parent_uid: null, order_idx: orderIdxOf(0) }];
    const before = graph().blocks;
    store("a", ops("A"));
    store("b", ops("B"));
    for (const id of ["a", "b"]) deleteBatch(t.db, rowOf(id).id, batchIdOf(id));
    store("s", [edit(CHILD, "stored")]);

    putBackBatches(t.db, [back("a", ops("A")), back("m", [edit(CHILD, "typed")]),
                          back("s", [])], NOW);

    expect(queued()).toEqual(["m", "s"]);
    expect(textOf(LINE)).toBe("B");
    for (const id of ["m", "s"]) deleteBatch(t.db, rowOf(id).id, batchIdOf(id));
    applyChanges(t.db, headWindow(), NOW);
    expect(graph().blocks).toEqual(before);
  });

  test("the same id twice stores one row, the first", () => {
    store("s", [edit(OTHER, "stored")]);

    putBackBatches(t.db, [back("m", [edit(LINE, "first")]), back("s", []),
                          back("m", [edit(LINE, "second")])], NOW);

    expect(queued()).toEqual(["m", "s"]);
    expect(textOf(LINE)).toBe("first");
  });

  test.each([
    ["names the batch", true], ["follows its ack", false],
  ])("a window that ships nothing and %s restores the newer text", (_, named) => {
    applyChanges(t.db, headWindow({ blocks: [{ ...SNAP.blocks[0], text: "newer" }] }), NOW);
    const before = graph();
    putBackBatches(t.db, [back("a", [edit(LINE, "typed")])], NOW);
    expect(textOf(LINE)).toBe("typed");
    if (!named) deleteBatch(t.db, rowOf("a").id, batchIdOf("a"));

    applyChanges(t.db, headWindow({ applied_batches: named
      ? [{ batch_id: batchIdOf("a"), seq: seqOf(7), skipped: [] }] : [] }), NOW);

    expect(queued()).toEqual([]);
    expect(graph()).toEqual(before);
  });

  test("the server's newer text replaces that of a batch it already had", () => {
    putBackBatches(t.db, [back("a", [edit(LINE, "typed")])], NOW);
    const window = headWindow({
      blocks: [{ ...SNAP.blocks[0], text: "newer" }],
      applied_batches: [{ batch_id: batchIdOf("a"), seq: seqOf(7), skipped: [] }],
    });

    expect(applyChanges(t.db, window, NOW)).toMatchObject({ status: "applied" });

    expect(queued()).toEqual([]);
    expect(textOf(LINE)).toBe("newer");
  });

  test("the rows end as if every batch had been stored in order", async () => {
    const drawn = replicaStateArb.filter((s) => s.blocks.length > 0)
      .chain((state) => fc.record({
        state: fc.constant(state), batches: batchesArb(state),
        stored: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
      }));
    const whole = await openTestDb();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await fc.assert(fc.property(drawn, ({ state, batches, stored }) => {
        for (const db of [whole.db, t.db]) {
          for (const row of readPendingRows(db)) deleteBatch(db, row.id, row.batch_id);
          applySnapshot(db, snapshotOf(state, 5), 1);
        }
        for (const [i, { batchId, ops }] of batches.entries()) {
          enqueueBatch(whole.db, ops, NOW, batchId);
          if (stored[i]) enqueueBatch(t.db, ops, NOW, batchId);
        }

        putBackBatches(t.db, batches.map((b) => ({ ...b, seen: null })), NOW);

        expect(queued()).toEqual(batches.map((b) => b.batchId));
        expect(graph()).toEqual(graph(whole.db));
      }), { numRuns: 300 });
    } finally {
      whole.close();
    }
  });
});

describe("a batch stored behind one that was not", () => {
  const behind = (id: string, after: string, text = id) =>
    enqueueBatch(t.db, [edit(LINE, text)], 100, batchIdOf(id), batchIdOf(after));
  const recorded = () => getMeta(t.db, "pending_follows");

  test("goes out after it, though only the replica knows of it", () => {
    behind("newer", "older");
    putBackBatches(t.db, [back("older", [edit(LINE, "older")])], NOW);
    expect(queued()).toEqual(["older", "newer"]);
    expect(textOf(LINE)).toBe("newer");
  });

  test("goes out after an earlier one too, when the one it names is acked", () => {
    store("acked", [edit(LINE, "acked")]);
    behind("newer", "acked");
    deleteBatch(t.db, rowOf("acked").id, batchIdOf("acked"));
    putBackBatches(t.db, [back("older", [edit(LINE, "older")]),
                          back("acked", [edit(LINE, "acked")])], NOW);
    expect(queued()).toEqual(["older", "newer"]);
    expect(textOf(LINE)).toBe("newer");
  });

  test("still does after a rebase in the same file", () => {
    behind("newer", "older");
    applySnapshot(t.db, SNAP, 200);
    putBackBatches(t.db, [back("older", [edit(LINE, "older")])], NOW);
    expect(queued()).toEqual(["older", "newer"]);
  });

  test("a batch with nothing ahead of it records nothing", () => {
    store("s", [edit(LINE, "s")]);
    expect(recorded()).toBeNull();
  });

  test("records of rows that are gone go at the next one", () => {
    behind("first", "older");
    deleteBatch(t.db, rowOf("first").id, batchIdOf("first"));
    behind("second", "older");
    expect(recorded()).not.toContain("first");
    expect(recorded()).toContain("second");
  });

  test("a record that fails to be stored takes its row with it", () => {
    const failing = failingOnce(t.db, /sync_client_meta/, "disk I/O error");
    expect(() => enqueueBatch(failing, [edit(LINE, "x")], 100, batchIdOf("newer"),
                              batchIdOf("older"))).toThrow();
    expect(queued()).toEqual([]);
  });

  test("a damaged record places nothing and stops nothing", () => {
    behind("newer", "older");
    setMeta(t.db, "pending_follows", "[[");
    putBackBatches(t.db, [back("older", [edit(LINE, "older")])], NOW);
    expect(queued()).toEqual(["newer", "older"]);
    behind("last", "older");
    expect(queued()).toEqual(["newer", "older", "last"]);
  });
});

describe("a batch the server has already, put back behind one it has not", () => {
  const placeOf = (uid: BlockUid) => t.db.select(
    "SELECT order_idx FROM blocks WHERE uid = ?", ["order_idx"], [uid])[0]?.order_idx;
  /** Both create a block at the top of a page whose blocks the server moved
   * for neither, as when another device had renamed that page. */
  const putBoth = () => putBackBatches(t.db, [
    back("sent-later", [create(uidOf("tuid-one"), "one")]),
    back("applied", [create(NEW, "two")])], NOW);
  const window = (over: Partial<Changes> = {}) =>
    applyChanges(t.db, headWindow(over), 200);

  test.each<[string, () => void]>([
    ["named by a window", () => window({ applied_batches: [
      { batch_id: batchIdOf("applied"), seq: seqOf(9), skipped: [] }] })],
    ["gone from the queue some other way", () => {
      deleteBatch(t.db, rowOf("applied").id, batchIdOf("applied"));
      window();
    }],
  ])("%s, leaves none of the other's effect behind", (_, settle) => {
    putBoth();
    settle();
    expect(queued()).toEqual(["sent-later"]);
    expect(placeOf(LINE)).toBe(1);

    deleteBatch(t.db, rowOf("sent-later").id, batchIdOf("sent-later"));
    window();

    expect([placeOf(LINE), placeOf(OTHER)]).toEqual([0, 1]);
  });
});

describe("a window short of the head that names a batch put back behind one "
  + "still waiting", () => {
  const texts = () => [LINE, NEW, OTHER].map(textOf);
  const names = (seq: SyncSeq | null) => ({ applied_batches: [
    { batch_id: batchIdOf("b"), seq, skipped: [] }] });
  const window = (over: Partial<Changes>) => applyChanges(t.db, headWindow(over), 200);
  const short = { next_since: seqOf(1000), latest_seq: seqOf(1500) };
  const head = { next_since: seqOf(1500), latest_seq: seqOf(1500) };
  /** What the server has of `b`. */
  const rowsOfB = [
    { ...SNAP.blocks[0], order_idx: orderIdxOf(1), text: "B text" },
    { ...SNAP.blocks[0], uid: NEW, order_idx: orderIdxOf(0), text: "B new" }];

  beforeEach(() => {
    store("b", [create(NEW, "B new"), edit(LINE, "B text")]);
    store("d", [edit(NEW, "D typed on")]);
    putBackBatches(t.db, [back("a", [edit(OTHER, "A text")]), back("b", [])], NOW);
    expect(queued()).toEqual(["a", "b", "d"]);
  });

  test.each([["later", seqOf(1400)], ["nowhere it says", null]])(
  "takes it from the queue and leaves its text shown, with its rows %s", (_, seq) => {
    expect(window({ ...short, ...names(seq) }))
      .toMatchObject({ dropped: [{ batch_id: "b", seq }] });
    expect(queued()).toEqual(["a", "d"]);
    expect(texts()).toEqual(["B text", "D typed on", "A text"]);

    window({ next_since: seqOf(1200), latest_seq: seqOf(1500) });
    expect(texts()).toEqual(["B text", "D typed on", "A text"]);

    window({ ...head, blocks: rowsOfB });
    expect(texts()).toEqual(["B text", "D typed on", "A text"]);
  });

  test("takes it from the queue once it has its rows", () => {
    expect(window({ ...short, ...names(seqOf(900)), blocks: rowsOfB }))
      .toMatchObject({ dropped: [{ batch_id: "b" }] });
    expect(texts()).toEqual(["B text", "D typed on", "A text"]);
  });

  test("shows the newer text of a row it does ship", () => {
    window({ ...short, ...names(seqOf(1400)),
             blocks: [{ ...SNAP.blocks[0], order_idx: orderIdxOf(1), text: "newer" }] });
    expect(texts()).toEqual(["newer", "D typed on", "A text"]);
  });

  test("and the one ahead may be acked before the next window", () => {
    window({ ...short, ...names(seqOf(1400)) });
    deleteBatch(t.db, rowOf("a").id, batchIdOf("a"));
    expect(texts()).toEqual(["B text", "D typed on", "A text"]);

    window({ ...head, blocks: [...rowsOfB,
      { ...SNAP.blocks[1], order_idx: orderIdxOf(2), text: "A text" }] });
    expect(texts()).toEqual(["B text", "D typed on", "A text"]);
    expect(t.db.select("SELECT order_idx FROM blocks WHERE uid = ?", ["order_idx"],
                       [LINE])).toEqual([{ order_idx: 1 }]);
  });
});

test("a window that names two batches behind one still waiting, with the rows of "
  + "the first only, keeps the line the second made under the first's", () => {
  const under = uidOf("tuid-under");
  store("n1", [create(NEW, "parent")]);
  store("n2", [create(under, "typed", 0, NEW)]);
  putBackBatches(t.db, [back("p", [edit(OTHER, "older")]), back("n1", []),
                        back("n2", [])], NOW);
  expect(queued()).toEqual(["p", "n1", "n2"]);

  applyChanges(t.db, headWindow({
    next_since: seqOf(1000), latest_seq: seqOf(1500),
    blocks: [{ ...SNAP.blocks[0], uid: NEW, order_idx: orderIdxOf(0), text: "parent" }],
    applied_batches: [
      { batch_id: batchIdOf("n1"), seq: seqOf(900), skipped: [] },
      { batch_id: batchIdOf("n2"), seq: seqOf(1400), skipped: [] }] }), 200);

  expect([NEW, under, OTHER].map(textOf)).toEqual(["parent", "typed", "older"]);
  expect(queued()).toEqual(["p"]);
});

test("a named batch whose rows an earlier window brought does not cover the newer text "
  + "that came with them", () => {
  store("p", [edit(OTHER, "older")]);
  const window = (over: Partial<Changes>) =>
    applyChanges(t.db, headWindow({ latest_seq: seqOf(1500), ...over }), 200);
  window({ next_since: seqOf(1000), blocks: [{ ...SNAP.blocks[0], text: "newer" }] });
  putBackBatches(t.db, [back("n", [edit(LINE, "n text")])], NOW);
  expect(queued()).toEqual(["p", "n"]);

  window({ next_since: seqOf(1200), applied_batches: [
    { batch_id: batchIdOf("n"), seq: seqOf(1000), skipped: [] }] });

  expect([LINE, OTHER].map(textOf)).toEqual(["newer", "older"]);
  expect(queued()).toEqual(["p"]);
});

test("a named delete whose tombstone an earlier window put off shows its block again "
  + "until the head", () => {
  store("p", [edit(LINE, "older")]);
  const window = (over: Partial<Changes>) => {
    applyChanges(t.db, headWindow({ latest_seq: seqOf(1500), ...over }), 200);
    return textOf(OTHER);
  };
  window({ next_since: seqOf(1000), tombstones: [{ kind: "block", entity_id: OTHER }] });
  putBackBatches(t.db, [back("n", [{ op: "delete", uid: OTHER }])], NOW);
  expect(textOf(OTHER)).toBeUndefined();

  expect(window({ next_since: seqOf(1200), applied_batches: [
    { batch_id: batchIdOf("n"), seq: seqOf(1000), skipped: [] }] })).toBe("server 1");
  expect(window({ next_since: seqOf(1500) })).toBeUndefined();
});

// No drawn batch has a seq that the cursor has reached: that one is not
// replayed, and the acked copy would cover the rows it came with.
test("a window that names batches behind one still waiting leaves the rows as if they "
  + "had been acked before the others were stored", async () => {
  const drawn = replicaStateArb.filter((s) => s.blocks.length > 0)
    .chain((state) => fc.record({
      state: fc.constant(state), batches: batchesArb(state).filter((b) => b.length > 1),
      later: fc.array(fc.constantFrom("unnamed" as const, seqOf(900), seqOf(1400), null),
                      { minLength: 2, maxLength: 2 }),
      shipped: fc.subarray(state.blocks),
    }));
  const acked = await openTestDb();
  const settleAll = (db: ReplicaDb) => {
    for (const row of readPendingRows(db)) deleteBatch(db, row.id, row.batch_id);
  };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await fc.assert(fc.property(drawn, ({ state, batches, later, shipped }) => {
      for (const db of [acked.db, t.db]) {
        settleAll(db);
        applySnapshot(db, snapshotOf(state, 5), 1);
      }
      const named = batches.flatMap(({ batchId }, i) => {
        const seq = i === 0 ? "unnamed" : later[i - 1];
        return seq === "unnamed" ? [] : [{ batch_id: batchId, seq, skipped: [] }];
      });
      const isNamed = (id: BatchId) => named.some((n) => n.batch_id === id);
      for (const { batchId, ops } of batches) enqueueBatch(t.db, ops, NOW, batchId);
      for (const { batchId, ops } of batches.filter((b) => isNamed(b.batchId))) {
        enqueueBatch(acked.db, ops, NOW, batchId);
      }
      settleAll(acked.db);
      for (const { batchId, ops } of batches.filter((b) => !isNamed(b.batchId))) {
        enqueueBatch(acked.db, ops, NOW, batchId);
      }

      for (const over of [
        { next_since: seqOf(1000), applied_batches: named,
          blocks: shipped.map((b) => ({ ...b, text: "newer", refs: [] })) },
        { next_since: seqOf(1500) },
      ]) {
        const [one, other] = [t.db, acked.db].map((db) =>
          applyChanges(db, headWindow({ latest_seq: seqOf(1500), ...over }), NOW).status);
        expect(one).toBe(other);
        // A drawn row may lie under a block that a named batch deleted.
        if (one !== "applied") return;
        expect(graph()).toEqual(graph(acked.db));
      }
    }), { numRuns: 200 });
  } finally {
    acked.close();
  }
});

test("a line that a named batch moved under a block, and the window's row has since "
  + "taken out, outlives the delete of that block put back ahead", () => {
  store("in", [{ op: "move", uid: CHILD, parent_uid: OTHER, order_idx: orderIdxOf(0) }]);
  putBackBatches(t.db, [back("gone", [{ op: "delete", uid: OTHER }]), back("in", [])], NOW);
  expect(queued()).toEqual(["gone", "in"]);

  applyChanges(t.db, headWindow({
    next_since: seqOf(1000), latest_seq: seqOf(1500),
    blocks: [{ ...SNAP.blocks[2], parent_uid: null }],
    applied_batches: [{ batch_id: batchIdOf("in"), seq: seqOf(1400), skipped: [] }],
  }), 200);

  expect(textOf(CHILD)).toBe("server 0");
  expect(textOf(OTHER)).toBeUndefined();
});

describe("a line that a batch the server has moved out of a block, which one put "
  + "back ahead of it deletes", () => {
  const out: BlockOp = { op: "move", uid: CHILD, parent_uid: null, order_idx: orderIdxOf(0) };
  const names = { applied_batches: [
    { batch_id: batchIdOf("out"), seq: seqOf(1400), skipped: [] }] };
  /** Another device put LINE under OTHER, and the rows of `out` are to come. */
  const window = () => applyChanges(t.db, headWindow({
    next_since: seqOf(1000), latest_seq: seqOf(1500), ...names,
    blocks: [{ ...SNAP.blocks[0], parent_uid: OTHER }] }), 200);
  const shown = () => t.db.select("SELECT uid, parent_uid FROM blocks ORDER BY uid",
                                  ["uid", "parent_uid"]);
  const childAlone = [{ uid: CHILD, parent_uid: null }];

  beforeEach(() => {
    store("out", [out]);
    putBackBatches(t.db, [back("gone", [{ op: "delete", uid: OTHER }]), back("out", [])], NOW);
    expect(queued()).toEqual(["gone", "out"]);
  });

  test("stays, as the server applies the delete last", () => {
    expect(window()).toMatchObject({ dropped: [{ batch_id: "out", seq: 1400 }] });
    expect(shown()).toEqual(childAlone);
    expect(queued()).toEqual(["gone"]);

    applyChanges(t.db, headWindow({
      next_since: seqOf(1500), latest_seq: seqOf(1500),
      blocks: [{ ...SNAP.blocks[2], parent_uid: null }] }), 200);
    expect(shown()).toEqual(childAlone);
  });

  test("stays through a put-back before the next window, which stores no batch "
    + "the server has", () => {
    window();
    putBackBatches(t.db, [back("typed", [edit(CHILD, "typed")]), back("out", [out])], NOW);

    expect(queued()).toEqual(["gone", "typed"]);
    expect(shown()).toEqual(childAlone);
    expect(textOf(CHILD)).toBe("typed");
  });

  test("stays while a refused batch waits for its repair", () => {
    store("refused", [edit(CHILD, "refused")]);
    putBackBatches(t.db, [back("first", [edit(CHILD, "first")]), back("gone", [])], NOW);
    markPoisoned(t.db, rowOf("first").id, "refused", batchIdOf("first"));

    window();

    expect(queued()).toEqual(["first", "gone", "refused"]);
    expect(shown()).toEqual(childAlone);
    expect(textOf(CHILD)).toBe("refused");
  });

  test("stays queued in a window that is rolled back", () => {
    const before = everything();
    const failing = failingOnce(t.db, /^DELETE FROM replay_batches/, "disk full");
    expect(() => applyChanges(failing, headWindow({
      next_since: seqOf(1000), latest_seq: seqOf(1500), ...names }), 200)).toThrow("disk full");
    expect(everything()).toEqual(before);
  });
});

test("a window short of the head takes the batches it names from the front of "
  + "the queue, wherever their rows are", () => {
  store("b", [edit(LINE, "B text")]);
  store("d", [edit(OTHER, "D text")]);

  const result = applyChanges(t.db, headWindow({
    next_since: seqOf(1000), latest_seq: seqOf(1500),
    applied_batches: [{ batch_id: batchIdOf("b"), seq: seqOf(1400), skipped: [] }],
  }), 200);

  expect(result).toMatchObject({ dropped: [{ batch_id: "b" }] });
  expect(queued()).toEqual(["d"]);
  expect([textOf(LINE), textOf(OTHER)]).toEqual(["B text", "D text"]);
});
