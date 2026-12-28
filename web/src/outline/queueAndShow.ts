// pattern: Imperative Shell
// A write that is not made in an outline: from a list, a query cell, a
// button, or an undo or redo.
import type { CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { WriteTicket } from "../sync/opQueue";
import { peekOutlineSession } from "./outlineSessions";

/** Queues `ops`, which are all on `titles`, and shows them at once in those
 * of the pages that are open. Throws what the queue does, with nothing
 * shown. */
export function queueAndShow(
  sync: { enqueue(ops: BlockOp[], scope?: readonly string[]): WriteTicket },
  ops: BlockOp[], titles: readonly CanonicalTitle[],
): WriteTicket {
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
