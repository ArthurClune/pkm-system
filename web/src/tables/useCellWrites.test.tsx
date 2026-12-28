import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { QueryRecordModel } from "../api/payloads";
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
