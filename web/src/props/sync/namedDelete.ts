// pattern: Functional Core
// Which line may be missing from the replica after a window that names a
// batch, though the server has it (docs/architecture/contracts/
// sync-recovery.md § Putting it back). Another device moved it, or a block
// above it, out of one that the batch deletes, and the replica has not been
// given the row of what moved.
//
// This passes over too much in one case. `given` holds no batch of this
// browser that was acked, or named by an earlier window, with its rows still
// to come. So a line that such a batch moved out counts as one that may be
// missing, though the replica should still show it.
import type { BlockUid } from "../../api/brands";
import type { BlockOp } from "../../api/ops";

export type Parents = ReadonlyMap<BlockUid, BlockUid | null>;

/** The lines that `ops` leave deleted when they alone are applied, in order,
 * to blocks placed as in `given`. An op on a block that is not there, or
 * under one, is skipped, as is a move of a block under itself. */
function deletedBy(given: Parents, ops: readonly BlockOp[]): ReadonlySet<BlockUid> {
  const tree = new Map(given);
  const deleted = new Set<BlockUid>();
  const isUnder = (uid: BlockUid, top: BlockUid): boolean => {
    const seen = new Set<BlockUid>();
    for (let at: BlockUid | null = uid; at !== null && !seen.has(at); at = tree.get(at) ?? null) {
      if (at === top) return true;
      seen.add(at);
    }
    return false;
  };
  for (const op of ops) {
    if (op.op === "delete") {
      for (const uid of [...tree.keys()].filter((one) => isUnder(one, op.uid))) {
        deleted.add(uid);
      }
      for (const uid of deleted) tree.delete(uid);
    } else if (op.op === "create" || op.op === "move") {
      const to = op.parent_uid ?? null;
      if (tree.has(op.uid) !== (op.op === "move")) continue;
      if (to !== null && (!tree.has(to) || isUnder(to, op.uid))) continue;
      tree.set(op.uid, to);
      deleted.delete(op.uid);
    }
  }
  return deleted;
}

/** Whether the window may leave `uid` missing: it has no row for it, and the
 * batches it names delete it, applied alone and in queue order to the rows
 * the replica had been `given` by the server before. A pending edit plays no
 * part, and a line the replica was never given is owed. */
export function mayBeMissing(uid: BlockUid, window: {
  given: Parents; named: readonly BlockOp[]; rows: ReadonlyMap<BlockUid, unknown>;
}): boolean {
  return !window.rows.has(uid) && deletedBy(window.given, window.named).has(uid);
}
