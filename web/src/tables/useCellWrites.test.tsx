// What the Undo of a cell's notice says of the words that it puts back.
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { QueryRecordModel } from "../api/payloads";
import { trackActiveOutlineWrite } from "../outline/outlineSessions";
import { noteOwnWrite, ownBlocks } from "../outline/ownWrites";
import { forUndo } from "../outline/ownText";
import { resetHistory } from "../outline/undoManager";
import { sha256Hex } from "../replica/sha256";
import { SyncContext } from "../sync/SyncProvider";
import { canonicalTitleOf, makeSync, orderIdxOf, pageIdOf,
         uidOf } from "../test-helpers";
import { useCellWrites } from "./useCellWrites";

const PAGE = canonicalTitleOf("Cell Writes");
const N = uidOf("tuid-n");
const NOTE = { name: "Note", label: "Note", key: "note" };

afterEach(() => { resetHistory(); });

const recordOf = (value: string): QueryRecordModel => ({
  key: "p:1", kind: "page", page_id: pageIdOf(1), page_title: PAGE,
  uid: null, row_title: "A row", result_uids: [N], insert_parent_uid: null,
  insert_before_order_idx: null, last_attr_order_idx: null,
  cells: { note: { uid: N, key_raw: "Note", text: `Note:: ${value}`, value,
                   value_start: "Note::".length } },
});

/** Makes the line "Note:: milk" in this tab, and of it each of `mine`. Then
 * sets the cell, which has `value` by then, to "milk" and undoes that.
 * Whether that text counts as this tab's own. */
function undoCell(value: string, mine: readonly string[] = []): boolean {
  const sync = makeSync();
  const { enqueue } = sync;
  sync.enqueue = (ops, scope) => {
    const ticket = enqueue(ops, scope);
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };
  noteOwnWrite([{ op: "create", uid: N, page_title: PAGE, parent_uid: null,
                  order_idx: orderIdxOf(0), text: "Note:: milk" }]);
  for (const text of mine) noteOwnWrite([{ op: "update_text", uid: N, text }]);
  const { result } = renderHook(() => useCellWrites(vi.fn()), {
    wrapper: ({ children }) => (
      <SyncContext.Provider value={sync}>{children}</SyncContext.Provider>) });
  act(() => { result.current.write(recordOf(value), NOTE, "milk"); });
  act(() => { result.current.notice!.undo!(); });
  expect(sync.sent.at(-1)).toMatchObject(
    [{ op: "update_text", uid: N, text: `Note:: ${value}` }]);
  return forUndo(ownBlocks().get(N)!)!.hashes.has(
    sha256Hex(`Note:: ${value}`));
}

it.each(["milk and tea", "goat"])(
  "does not make another device's %s this tab's own", (value) => {
    expect(undoCell(value)).toBe(false);
  });

it("keeps this tab's own text its own", () => {
  expect(undoCell("oat", ["Note:: oat"])).toBe(true);
});
