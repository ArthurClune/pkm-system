// pattern: Functional Core
// Whose words each block holds, as the server records it, and the copy that a
// delete has it keep: what a test's fake server goes by. Written from
// docs/architecture/contracts/write-path.md § Block authors, and held to the
// server's own by shared/fixtures/block_authors.json.
import type { BlockUid, ClientId } from "./api/brands";
import type { BlockOp, DeleteOp } from "./api/ops";
import { subtreeHash } from "./replica/subtreeHash";

export interface Authors {
  readonly made_by: ClientId | null;
  readonly placed_by: ClientId | null;
}
const NOBODY: Authors = { made_by: null, placed_by: null };

/** A block and all that is under it, itself first; none when it is gone. */
export type Subtree = readonly (readonly [BlockUid, string])[];

export class BlockAuthors {
  readonly #rows = new Map<BlockUid, Authors>();

  of(uid: BlockUid): Authors {
    return this.#rows.get(uid) ?? NOBODY;
  }

  /** The server took `op` from `by`, and it made `before` into `after`: the
   * subtree of the op's block then and now. Whether it kept a copy. */
  take(op: BlockOp, by: ClientId, before: Subtree, after: Subtree): boolean {
    if (!("uid" in op)) return false;
    const kept = (author: ClientId | null) => (author === by ? by : null);
    const was = this.#rows.get(op.uid);
    if (op.op === "create" && before.length === 0 && after.length > 0) {
      this.#rows.set(op.uid, {
        made_by: was ? kept(was.made_by) : by, placed_by: by });
    } else if (op.op === "update_text" && before.length > 0
      && before[0][1] !== after[0][1]) {
      this.#rows.set(op.uid, { made_by: kept(this.of(op.uid).made_by),
                               placed_by: kept(this.of(op.uid).placed_by) });
    } else if (op.op === "delete") {
      const keeps = before.length > 0 && this.#keepsCopy(op, by, before);
      for (const [uid] of before) this.#rows.set(uid, this.of(uid));
      return keeps;
    }
    return false;
  }

  /** The server copied a deleted block's text into this one. */
  copiedIn(uid: BlockUid): void {
    this.#rows.set(uid, NOBODY);
  }

  #keepsCopy(op: DeleteOp, by: ClientId, takes: Subtree): boolean {
    if (op.copy_unless != null) {
      const author = op.copy_unless === "made_here" ? "made_by" : "placed_by";
      return takes.some(([uid]) => this.of(uid)[author] !== by);
    }
    return op.base_subtree_hash != null
      && op.base_subtree_hash !== subtreeHash(takes);
  }
}
