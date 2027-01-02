// pattern: Imperative Shell
// A write that is not made in an outline: from a list, a query cell, a
// button, or an undo or redo.
import type { CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { WriteTicket } from "../sync/opQueue";
import { editRefusal } from "./editRefusal";
import { peekOutlineSession } from "./outlineSessions";

/** The server would refuse the write. The message is the user's notice. */
export class WriteRefusedError extends Error {}

/** What to tell the user of an error that `queueAndShow` threw. */
export const unsentNotice = (error: unknown): string =>
  error instanceof WriteRefusedError ? error.message : String(error);

/** Queues `ops`, which are all on `titles`, and shows them at once in those
 * of the pages that are open. Throws a WriteRefusedError for a batch the
 * server would refuse, and what the queue does, with nothing shown. */
export function queueAndShow(
  sync: { enqueue(ops: BlockOp[], scope?: readonly string[]): WriteTicket },
  ops: BlockOp[], titles: readonly CanonicalTitle[],
): WriteTicket {
  const refusal = editRefusal(null, ops, []);
  if (refusal !== null) throw new WriteRefusedError(refusal);
  const ticket = sync.enqueue(ops, ["page", ...titles]);
  for (const title of titles) {
    const handle = peekOutlineSession(title);
    if (!handle) continue;
    try {
      handle.applyLocal(ticket, ops);
    } finally {
      handle.release();
    }
  }
  return ticket;
}
