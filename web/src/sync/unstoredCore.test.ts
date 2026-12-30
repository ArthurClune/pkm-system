import { describe, expect, it } from "vitest";
import type { BlockOp } from "../api/ops";
import { sha256Hex } from "../replica/sha256";
import {
  batchIdOf, canonicalTitleOf, clientIdOf, jsonRecord, orderIdxOf,
  rawTitleOf, seqOf, uidOf,
} from "../test-helpers";
import {
  entryKey, ownerOf, parseEntry, parsePosition, planPutBack, serialiseEntry,
  serialisePosition, type BatchEntry, type DraftEntry, type PutBackPlan,
} from "./unstoredCore";

const U1 = uidOf("tuid-u1");
const SEEN = { cursor: seqOf(7), generation: "g1" };

const batch = (id: string, order: number,
               over: Partial<BatchEntry> = {}): BatchEntry => ({
  kind: "batch", id: batchIdOf(id), order, replica: true, seen: null,
  ops: [{ op: "delete", uid: U1 }], takesIn: null, ...over,
});
const draft = (id: string, order: number,
               over: Partial<DraftEntry> = {}): DraftEntry => ({
  kind: "draft", id: batchIdOf(id), order, replica: true, seen: null,
  uid: U1, text: "new", base: "old", pageTitle: canonicalTitleOf("Page"),
  ...over,
});
const ids = (plan: PutBackPlan): string[] =>
  plan.batches.map((b) => b.batchId);

describe("entry keys", () => {
  it("name the page load and the entry", () => {
    const key = entryKey(clientIdOf("tab-1"), batchIdOf("b_1"));
    expect(key).toBe("pkm.unstored.v1.tab-1.b_1");
    expect(ownerOf(key)).toBe("tab-1");
  });

  it.each([
    "pkm.sync-position.v1", "pkm.unstored.v2.tab.b", "pkm.unstored.v1.tab",
    "pkm.unstored.v1..b", "x.pkm.unstored.v1.tab.b",
  ])("%s belongs to no page load", (key) => {
    expect(ownerOf(key)).toBeNull();
  });
});

describe("stored entries", () => {
  const everyOp: BlockOp[] = [
    { op: "create", uid: U1, page_title: rawTitleOf("P"),
      parent_uid: null, order_idx: orderIdxOf(0), text: "t" },
    { op: "update_text", uid: U1, text: "\ud800 lone" },
    { op: "move", uid: U1, parent_uid: null, order_idx: orderIdxOf(1) },
    { op: "delete", uid: U1, base_subtree_hash: sha256Hex("x") },
    { op: "set_collapsed", uid: U1, collapsed: true },
    { op: "set_heading", uid: U1, heading: null },
    { op: "set_view_type", uid: U1, view_type: "numbered" },
    { op: "create_page", page_title: rawTitleOf("P") },
  ];

  it.each([
    ["a batch", batch("b1", 3, { ops: everyOp, seen: SEEN,
                                 takesIn: batchIdOf("d1") })],
    ["a batch with nothing optional", batch("b1", 3, { replica: false })],
    ["a draft", draft("d1", 4, { seen: SEEN })],
  ])("%s reads back as it was written", (_name, entry) => {
    expect(parseEntry(serialiseEntry(entry))).toEqual(entry);
  });

  it("keeps the ops byte for byte", () => {
    const back = parseEntry(serialiseEntry(batch("b1", 1, { ops: everyOp })));
    expect(back?.kind === "batch" && JSON.stringify(back.ops))
      .toBe(JSON.stringify(everyOp));
  });

  it.each([null, "", "{not json", "null", "[]", "3"])(
    "%j is no entry", (raw) => { expect(parseEntry(raw)).toBeNull(); });

  const changed = (entry: BatchEntry | DraftEntry,
                   over: Record<string, unknown>): string =>
    JSON.stringify({ ...jsonRecord(JSON.parse(serialiseEntry(entry))), ...over });

  it("an entry of another version is no entry", () => {
    expect(parseEntry(changed(batch("b1", 1), { v: 2 }))).toBeNull();
  });

  it.each(["v", "kind", "id", "order", "replica", "seen", "ops", "takesIn"])(
    "a batch without %s is no entry", (field) => {
      expect(parseEntry(changed(batch("b1", 1), { [field]: undefined })))
        .toBeNull();
    });

  it.each(["uid", "text", "base", "pageTitle"])(
    "a draft without %s is no entry", (field) => {
      expect(parseEntry(changed(draft("d1", 1), { [field]: undefined })))
        .toBeNull();
    });

  it.each([
    ["an op of an unknown kind", { ops: [{ op: "explode", uid: U1 }] }],
    ["an op named like an object's own member", { ops: [{ op: "toString" }] }],
    ["an op without its text", { ops: [{ op: "update_text", uid: U1 }] }],
    ["an op that is no object", { ops: [null] }],
    ["no ops", { ops: [] }],
    ["a damaged position", { seen: { cursor: "7", generation: "g" } }],
    ["an order that is no whole number", { order: 1.5 }],
  ])("a batch with %s is no entry", (_name, over) => {
    expect(parseEntry(changed(batch("b1", 1), over))).toBeNull();
  });

  const create = { op: "create", uid: U1, page_title: "P", order_idx: 0,
                   text: "t" };
  const move = { op: "move", uid: U1, parent_uid: null, order_idx: 0 };
  it.each([
    ["a create's parent_uid", { ...create, parent_uid: "((" }],
    ["a create's heading", { ...create, heading: 4 }],
    ["a create's view_type", { ...create, view_type: "table" }],
    ["an edit's base_text_hash",
     { op: "update_text", uid: U1, text: "t", base_text_hash: "abc" }],
    ["an edit's page_title",
     { op: "update_text", uid: U1, text: "t", page_title: 3 }],
    ["a move's page_title", { ...move, page_title: 3 }],
    ["a delete's base_subtree_hash",
     { op: "delete", uid: U1, base_subtree_hash: "abc" }],
    ["a delete's copy_unless", { op: "delete", uid: U1, copy_unless: "never" }],
    ["a set_heading's heading", { op: "set_heading", uid: U1, heading: "1" }],
    ["a set_view_type's view_type",
     { op: "set_view_type", uid: U1, view_type: "table" }],
  ])("a batch with %s damaged is no entry", (_name, op) => {
    expect(parseEntry(changed(batch("b1", 1), { ops: [op] }))).toBeNull();
  });

  it("an op may hold null or a value in each optional member", () => {
    const sha = sha256Hex("x");
    const ops: BlockOp[] = [
      { op: "create", uid: U1, page_title: rawTitleOf("P"), text: "t",
        order_idx: orderIdxOf(0), parent_uid: U1, heading: 3,
        view_type: "document" },
      { op: "create", uid: U1, page_title: rawTitleOf("P"), text: "t",
        order_idx: orderIdxOf(0), parent_uid: null, heading: null,
        view_type: null },
      { op: "update_text", uid: U1, text: "t", base_text_hash: sha,
        page_title: rawTitleOf("P") },
      { op: "update_text", uid: U1, text: "t", base_text_hash: null,
        page_title: null },
      { op: "move", uid: U1, parent_uid: U1, order_idx: orderIdxOf(0),
        page_title: null },
      { op: "delete", uid: U1, base_subtree_hash: null, copy_unless: null },
      { op: "delete", uid: U1, base_subtree_hash: sha,
        copy_unless: "placed_here" },
      { op: "set_heading", uid: U1 },
    ];
    const entry = batch("b1", 1, { ops });
    expect(parseEntry(serialiseEntry(entry))).toEqual(entry);
  });

  it("a draft of no block is no entry", () => {
    expect(parseEntry(changed(draft("d1", 1), { uid: "((" }))).toBeNull();
  });
});

describe("the sync position", () => {
  it("reads back as it was written", () => {
    expect(parsePosition(serialisePosition(SEEN))).toEqual(SEEN);
  });

  it.each([null, "{", "{}", JSON.stringify({ cursor: 7 })])(
    "%j is no position", (raw) => { expect(parsePosition(raw)).toBeNull(); });
});

describe("planPutBack", () => {
  it("takes batches in the order they were made, then drafts, across page "
     + "loads", () => {
    const { plan, left } = planPutBack([
      [draft("d5", 5), batch("b4", 4), batch("b1", 1)],
      [batch("b3", 3), draft("d2", 2)],
    ], true);
    expect(ids(plan)).toEqual(["b1", "b3", "b4", "d2", "d5"]);
    expect(left).toEqual([]);
  });

  it("gives a batch back with its id, its ops and its own position", () => {
    const entry = batch("b1", 1, { seen: SEEN });
    expect(planPutBack([[entry]], true).plan).toEqual({
      batches: [{ batchId: "b1", ops: entry.ops, seen: SEEN }],
      refused: [], drop: [],
    });
  });

  it("gives back every op of a batch, in order, once it has been stored", () => {
    const entry = batch("b1", 1, { ops: [
      { op: "create", uid: U1, page_title: rawTitleOf("Page"), parent_uid: null,
        order_idx: orderIdxOf(0), text: "one" },
      { op: "update_text", uid: U1, text: "two" },
      { op: "set_collapsed", uid: U1, collapsed: true }] });
    const { plan } = planPutBack([[parseEntry(serialiseEntry(entry))!]], true);
    expect(plan.batches[0].ops).toEqual([
      { op: "create", uid: "tuid-u1", page_title: "Page", parent_uid: null,
        order_idx: 0, text: "one" },
      { op: "update_text", uid: "tuid-u1", text: "two" },
      { op: "set_collapsed", uid: "tuid-u1", collapsed: true }]);
  });

  it("drops a draft that a batch takes in", () => {
    const { plan } = planPutBack(
      [[draft("d1", 1), batch("b2", 2, { takesIn: batchIdOf("d1") })]], true);
    expect(ids(plan)).toEqual(["b2"]);
    expect(plan.drop).toEqual(["d1"]);
  });

  it("drops a draft that changed nothing", () => {
    const { plan } = planPutBack([[draft("d1", 1, { text: "old" })]], true);
    expect(plan).toEqual({ batches: [], refused: [], drop: ["d1"] });
  });

  it("turns a draft into the edit it would have flushed, half-typed link "
     + "included", () => {
    const { plan } = planPutBack(
      [[draft("d1", 1, { text: "see [[Half ti", seen: SEEN })]], true);
    expect(plan.batches).toEqual([{
      batchId: "d1", seen: SEEN, draft: true,
      ops: [{ op: "update_text", uid: U1, text: "see [[Half ti",
              base_text_hash: sha256Hex("old"), page_title: "Page" }],
    }]);
  });

  it("gives a draft the well-formed text an enqueue would have", () => {
    const { plan } = planPutBack([[draft("d1", 1, { text: "a\ud800" })]], true);
    expect(plan.batches[0].ops).toMatchObject([{ text: "a\ufffd" }]);
  });

  it("hands back a draft whose link names a refused title", () => {
    const entry = draft("d1", 1, { text: "see [[C#]]" });
    const { plan } = planPutBack([[entry, batch("b2", 2)]], true);
    expect(ids(plan)).toEqual(["b2"]);
    expect(plan.refused).toEqual([entry]);
    expect(plan.drop).toEqual([]);
  });

  it("without a replica, leaves whole a claim holding a replica's entry", () => {
    const { plan, left } = planPutBack([
      [batch("b1", 1, { replica: false }), batch("b2", 2)],
      [batch("b3", 3, { replica: false }),
       draft("d4", 4, { replica: false })],
      [draft("d5", 5)],
    ], false);
    expect(ids(plan)).toEqual(["b3", "d4"]);
    expect(left).toEqual([0, 2]);
  });

  it("with a replica, takes every claim", () => {
    const { plan, left } = planPutBack(
      [[batch("b1", 1, { replica: false })], [batch("b2", 2)]], true);
    expect(ids(plan)).toEqual(["b1", "b2"]);
    expect(left).toEqual([]);
  });
});
