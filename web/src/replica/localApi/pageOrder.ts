// pattern: Functional Core
// The order a page shows blocks in and what each todo is under, as server
// grouping.page_order and grouping._todo_nesting work them out.

import type { BlockUid, OrderIdx } from "../../api/brands";
import type { TodoItem } from "../../api/payloads";
import { todoOf } from "../../grammar/todo";

/** A block's `[parent_uid, order_idx, text]`. */
export type BlockPosition = readonly [BlockUid | null, OrderIdx, string];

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

type Under = Pick<TodoItem, "parent" | "section">;

/** What each block of `tree` is under, were it a todo. In page `order` a
 * block's parent is worked out before it, so each block is looked at once;
 * one whose parent comes later (a corrupt cycle) starts from nothing. */
export function todoNesting(
  tree: ReadonlyMap<BlockUid, BlockPosition>, order: Iterable<BlockUid>,
): Map<BlockUid, Under> {
  const nesting = new Map<BlockUid, Under>();
  for (const uid of order) {
    const above = tree.get(uid)?.[0] ?? null;
    const position = above === null ? undefined : tree.get(above);
    if (above === null || position === undefined) {
      nesting.set(uid, {});
      continue;
    }
    const text = position[2];
    const over = nesting.get(above) ?? {};
    if (todoOf(text) !== null) nesting.set(uid, { ...over, parent: above });
    else {
      nesting.set(uid, over.parent === undefined
        ? { section: { uid: above, text } } : over);
    }
  }
  return nesting;
}
