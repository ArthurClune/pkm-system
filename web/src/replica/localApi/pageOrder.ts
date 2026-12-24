// pattern: Functional Core
// The order a page shows blocks in, as server grouping.page_order ranks it.

import type { BlockUid, OrderIdx } from "../../api/brands";

/** A block's `[parent_uid, order_idx]`. */
export type BlockPosition = readonly [BlockUid | null, OrderIdx];

const compare = <T extends number | string>(a: T, b: T): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** Each uid's rank: depth first, a parent before its children, siblings by
 * `(order_idx, uid)`. `tree` holds every ancestor of the blocks to be
 * compared. Blocks no root reaches (a corrupt parent cycle) rank after the
 * rest. */
export function pageOrder(
  tree: ReadonlyMap<BlockUid, BlockPosition>,
): Map<BlockUid, number> {
  const ordered = [...tree]
    .sort(([a, [, i]], [b, [, j]]) => compare(i, j) || compare(a, b));
  const children = new Map<BlockUid, BlockUid[]>();
  const roots: BlockUid[] = [];
  for (const [uid, [parent]] of ordered) {
    if (parent === null) roots.push(uid);
    else {
      const siblings = children.get(parent);
      if (siblings) siblings.push(uid);
      else children.set(parent, [uid]);
    }
  }
  const ranks = new Map<BlockUid, number>();
  // a stack, not recursion: a chain may be deeper than the call stack
  for (const start of [...roots, ...ordered.map(([uid]) => uid)]) {
    const stack = [start];
    for (let uid = stack.pop(); uid !== undefined; uid = stack.pop()) {
      if (ranks.has(uid)) continue;
      ranks.set(uid, ranks.size);
      const below = children.get(uid) ?? [];
      for (let i = below.length - 1; i >= 0; i--) stack.push(below[i]);
    }
  }
  return ranks;
}
