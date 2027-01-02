import { expect, test } from "vitest";
import type { BlockUid } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import { orderIdxOf, rawTitleOf, uidOf } from "../../test-helpers";
import { mayBeMissing, type Parents, withOps } from "./namedDelete";

const TOP = uidOf("tuid-top");
const LINE = uidOf("tuid-line");
const UNDER = uidOf("tuid-under");
const OTHER = uidOf("tuid-other");

/** LINE is under TOP, and UNDER is under LINE. */
const GIVEN: Parents = new Map([[TOP, null], [LINE, TOP], [UNDER, LINE], [OTHER, null]]);
const remove = (uid: BlockUid): BlockOp => ({ op: "delete", uid });
const move = (uid: BlockUid, to: BlockUid | null): BlockOp =>
  ({ op: "move", uid, parent_uid: to, order_idx: orderIdxOf(0) });
const create = (uid: BlockUid, to: BlockUid | null): BlockOp =>
  ({ op: "create", uid, parent_uid: to, order_idx: orderIdxOf(0), text: "",
     page_title: rawTitleOf("P") });
const missing = (uid: BlockUid, named: BlockOp[], shipped: BlockUid[] = [],
                 given = GIVEN): boolean =>
  mayBeMissing(uid, { given, named, rows: new Map(shipped.map((one) => [one, null])) });

test("a line goes with a block that a named batch deletes, at any depth", () => {
  expect([TOP, LINE, UNDER, OTHER].map((uid) => missing(uid, [remove(TOP)])))
    .toEqual([true, true, true, false]);
});

test("not when the window has its row", () => {
  expect(missing(LINE, [remove(TOP)], [LINE])).toBe(false);
  expect(missing(LINE, [remove(TOP)], [TOP])).toBe(true);
});

test("not when no named batch deletes a block above it", () => {
  expect(missing(LINE, [])).toBe(false);
  expect(missing(LINE, [remove(OTHER), move(LINE, OTHER)])).toBe(false);
});

test("not when the replica was never given it", () => {
  expect(missing(LINE, [remove(TOP)], [], new Map([[TOP, null]]))).toBe(false);
});

test("a named move counts by its place among the named ops", () => {
  expect(missing(LINE, [move(LINE, null), remove(TOP)])).toBe(false);
  expect(missing(LINE, [remove(TOP), move(LINE, null)])).toBe(true);
  expect(missing(OTHER, [move(OTHER, LINE), remove(TOP)])).toBe(true);
});

test("a move that is skipped moves nothing", () => {
  expect(missing(LINE, [remove(OTHER), move(LINE, OTHER), remove(TOP)])).toBe(true);
  expect(missing(TOP, [move(TOP, UNDER), remove(LINE)])).toBe(false);
});

test("a line that a named batch makes is placed by it", () => {
  const made = uidOf("tuid-made");
  expect(missing(made, [create(made, LINE), remove(TOP)])).toBe(true);
  expect(missing(made, [create(made, null), remove(TOP)])).toBe(false);
  expect(missing(LINE, [create(LINE, null), remove(TOP)])).toBe(true);
  expect(missing(LINE, [remove(TOP), create(LINE, null)])).toBe(false);
});

test("a line that this browser had moved out is no longer under the block", () => {
  const heard = withOps(GIVEN, [move(LINE, null)]).tree;
  expect(missing(LINE, [remove(TOP)], [], heard)).toBe(false);
  expect(missing(UNDER, [remove(TOP)], [], heard)).toBe(false);
  expect(missing(LINE, [remove(TOP)], [], withOps(GIVEN, [move(LINE, UNDER)]).tree)).toBe(true);
  expect(GIVEN.get(LINE)).toBe(TOP);
});
