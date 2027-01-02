import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { QueryRecordModel } from "../api/payloads";
import { MAX_BLOCK_TEXT_CHARS,
         TEXT_LENGTH_NOTICE } from "../grammar/textLimits";
import { MAX_PAGE_TITLE_CHARS,
         TITLE_LENGTH_NOTICE } from "../grammar/titleLength";
import { TITLE_SYNTAX_NOTICE } from "../replica/titles";
import { WriteDiscardedError, type DeliveryOutcome } from "../sync/opQueue";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, defer, makeSync, pageIdOf,
         uidOf } from "../test-helpers";
import { useCellWrites } from "./useCellWrites";

const PAGE = canonicalTitleOf("Cell Writes");
const N = uidOf("tuid-n");
const NOTE = { name: "Note", label: "Note", key: "note" };

const recordOf = (value: string): QueryRecordModel => ({
  key: "p:1", kind: "page", page_id: pageIdOf(1), page_title: PAGE,
  uid: null, row_title: "A row", result_uids: [N], insert_parent_uid: null,
  insert_before_order_idx: null, last_attr_order_idx: null,
  cells: { note: { uid: N, key_raw: "Note", text: `Note:: ${value}`, value,
                   value_start: "Note::".length } },
});

it.each([
  ["the server refused", new Error("no room"),
   "The write to Cell Writes failed: Error: no room"],
  ["a reset discarded", new WriteDiscardedError(), undefined],
])("takes back a write that %s", async (_why, error, said) => {
  const sync = makeSync();
  const { enqueue } = sync;
  const answer = defer<DeliveryOutcome>();
  sync.enqueue = (ops, scope) =>
    ({ ...enqueue(ops, scope), delivered: answer.promise });
  let record = recordOf("oat");
  const patch: Parameters<typeof useCellWrites>[0] =
    (_key, fix) => { record = fix(record); };
  const { result } = renderHook(() => useCellWrites(patch), {
    wrapper: ({ children }) => (
      <SyncContext.Provider value={sync}>{children}</SyncContext.Provider>) });
  act(() => { result.current.write(recordOf("oat"), NOTE, "milk"); });
  expect(record.cells.note.value).toBe("milk");
  expect(result.current.notice?.message).toMatch(/milk/);

  await act(async () => {
    answer.resolve({ status: "failed", error });
    await result.current.settled();
  });
  expect(record.cells.note.value).toBe("oat");
  expect(result.current.notice?.message).toBe(said);
});

it.each([
  ["links a title that is too long",
   `[[${"x".repeat(MAX_PAGE_TITLE_CHARS + 1)}]]`, TITLE_LENGTH_NOTICE],
  ["links a title that holds ref syntax", "[[a#b]]", TITLE_SYNTAX_NOTICE],
  ["is too long", "x".repeat(MAX_BLOCK_TEXT_CHARS), TEXT_LENGTH_NOTICE],
])("sends nothing and says why when a value %s", (_why, value, said) => {
  const sync = makeSync();
  let record = recordOf("oat");
  const patch: Parameters<typeof useCellWrites>[0] =
    (_key, fix) => { record = fix(record); };
  const { result } = renderHook(() => useCellWrites(patch), {
    wrapper: ({ children }) => (
      <SyncContext.Provider value={sync}>{children}</SyncContext.Provider>) });
  let sent = true;
  act(() => { sent = result.current.write(record, NOTE, value); });
  expect(sync.sent).toEqual([]);
  expect(sent).toBe(false);
  expect(record).toEqual(recordOf("oat"));
  expect(result.current.notice?.message).toBe(said);
  expect(result.current.notice?.undo).toBeUndefined();
});
