// pattern: Imperative Shell
// A query table's cell writes: each goes through the op queue scoped to the
// record's page, shows at once in the record and in an open copy of that
// page, and leaves a notice whose Undo sends the inverse captured when the
// write was made.
//
// DataTable may commit an open cell after this hook's cleanup has run (its
// unmount commit), so `write` uses nothing the cleanup tears down.
//
// `settled` lets Refresh wait for the writes it would otherwise race: the
// click's own mousedown commits an open cell, and records requested before
// that write reaches the server would show the old value.
import { useCallback, useRef } from "react";
import type { BlockOp } from "../api/ops";
import type { QueryRecordModel } from "../api/payloads";
import { textLimitNotice, textLimitViolation } from "../grammar/textLimits";
import { peekOutlineSession } from "../outline/outlineSessions";
import { WriteDiscardedError, type DeliveryOutcome,
         type WriteTicket } from "../sync/opQueue";
import { useSyncActions } from "../sync/SyncProvider";
import { newUid } from "../uid";
import {
  inverseCellWrite, patchRecord, restoreCell, writeMessage, type QueryColumn,
} from "./queryView";
import { planCellWrite } from "./records";
import { useWriteNotice } from "./useWriteNotice";

type Fix = (r: QueryRecordModel) => QueryRecordModel;
type Patch = (recordKey: string, fn: Fix) => void;

export function useCellWrites(patch: Patch) {
  const sync = useSyncActions();
  const { notice, noticeRef, show, dismiss } = useWriteNotice();
  const inFlight = useRef(new Set<Promise<void>>());

  // `shown` is the record as the sent ops leave it, shown from the enqueue
  // on, so a re-edit plans against the new text; `unsent` replaces it if
  // the queue drops them. Only `delivered` failing means dropped: a
  // `settled` failure the replica did not reject still retains and delivers
  // the ops. A drop the server or replica refused also desyncs, and the
  // resync refetch that follows replaces whatever this revert left. One that
  // the user discarded takes its notice down with `untell`, and says nothing.
  const send = useCallback((r: QueryRecordModel, ops: BlockOp[],
                            shown: Fix, unsent: Fix,
                            untell: () => void): boolean => {
    for (const op of ops) {
      if (op.op !== "update_text" && op.op !== "create") continue;
      const over = textLimitViolation(op.text);
      if (over !== null) {
        show(textLimitNotice(over));
        return false;
      }
    }
    let ticket: WriteTicket;
    try {
      ticket = sync.enqueue(ops, ["page", r.page_title]);
    } catch (e: unknown) {
      show(String(e));
      return false;
    }
    const handle = peekOutlineSession(r.page_title);
    if (handle) {
      try {
        handle.applyLocal(ticket, ops);
      } finally {
        handle.release();
      }
    }
    patch(r.key, shown);
    const done = ticket.delivered
      .catch((error: unknown): DeliveryOutcome => ({ status: "failed", error }))
      .then((outcome) => {
        inFlight.current.delete(done);
        if (outcome.status === "delivered") return;
        patch(r.key, unsent);
        if (outcome.error instanceof WriteDiscardedError) untell();
        else show(`The write to ${r.page_title} failed: ${String(outcome.error)}`);
      });
    inFlight.current.add(done);
    return true;
  }, [sync, patch, show]);

  /** False when nothing was sent: no change, or a refused write. */
  const write = useCallback((r: QueryRecordModel, column: QueryColumn,
                             value: string): boolean => {
    const { key } = column;
    const ops = planCellWrite(r, key, column.label, value, newUid);
    if (ops.length === 0) return false;
    const inverse = inverseCellWrite(r, key, ops);
    const written: Fix = (cur) => patchRecord(cur, key, ops);
    const undone: Fix = (cur) => restoreCell(cur, r, key);
    let untell = (): void => undefined;
    if (!send(r, ops, written, undone, () => untell())) return false;
    untell = show(
      writeMessage(r.cells[key]?.key_raw ?? column.label, value, r.page_title),
      { replays: inverse, run: () => {
        send(r, inverse, undone, written, () => undefined);
      } });
    return true;
  }, [send, show]);

  /** Resolves once every write sent so far is delivered or failed; null
   * when none is out, so a caller can act in the same task. */
  const settled = useCallback((): Promise<void> | null => {
    const out = [...inFlight.current];
    return out.length === 0 ? null : Promise.all(out).then(() => undefined);
  }, []);

  return { write, notice, dismiss, noticeRef, settled };
}
