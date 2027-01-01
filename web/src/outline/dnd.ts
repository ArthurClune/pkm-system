// pattern: Functional Core
// Drop-semantics for block drag-and-drop: which boundaries and depths are
// legal, and what move op a (boundary, depth) resolves to. The DOM shell
// (useDropZone) only measures pixels and calls in here.
import type { BlockUid, OrderIdx, CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { BlockNode } from "../api/payloads";
import { MAX_OUTLINE_DEPTH } from "./depthCap";
import { groupMoveOps } from "./edits";
import { FIRST_ORDER_IDX, orderIdxAfter, orderIdxPlus } from "./orderIdx";
import type { OutlineReplayAction } from "./outlineState";
import { applyOps, locate } from "./tree";

export const INDENT_PX = 30; // .block-children: 22px margin-left + 8px padding

/** A drag of blocks already in the outline. */
export interface BlockDragSource {
  kind: "blocks";
  /** The grabbed block (the drag handle). */
  uid: BlockUid;
  pageTitle: CanonicalTitle;
  /** When the grabbed block is part of a multi-block selection, the whole
   * group being dragged: the selection's root uids in document order,
   * including `uid`. Absent for a plain single-block drag. */
  uids?: BlockUid[];
  /** How many levels the tallest dragged root's subtree reaches below it
   * (0 for leaves), so the drop zone offers no depth that would put a
   * descendant past the outline depth cap. */
  height: number;
}

/** Files dragged in from outside the app. It carries nothing: the File
 * objects are only readable at drop time, and the drop target is resolved
 * from the same geometry a block drag uses. */
export interface FileDragSource { kind: "files" }

export type DragSource = BlockDragSource | FileDragSource;

/** The type a block drag's dataTransfer carries. A drag event that carries
 * files without it is not the block drag in progress: one whose dragend never
 * came (its handle left the document mid-drag) must not take a file drop. */
export const BLOCK_DRAG_TYPE = "application/x-pkm-block";

/** Every uid a drag carries (the group when present, else the grab handle). */
export function dragUids(drag: BlockDragSource): BlockUid[] {
  return drag.uids ?? [drag.uid];
}
export interface DropTarget {
  parent_uid: BlockUid | null;
  order_idx: OrderIdx;
  page_title: CanonicalTitle;
}
export interface DropRow { uid: BlockUid; depth: number; collapsed: boolean }

// The pointer's resolved drop location: which gap among dropRows() (the
// boundary) and which indent level within what that gap allows (the
// depth). The two are always produced and consumed together -- a drag's
// candidate, the indicator it draws, and the move resolveDrop resolves it
// to -- so a named pair keeps a caller from passing them in the wrong order.
export interface DropPosition { boundary: number; depth: number }

/** On-screen rows (collapsed children hidden), excluding every dragged
 * subtree when the drag comes from this page — boundaries behave as if the
 * blocks were already lifted out. */
export function dropRows(blocks: BlockNode[], drag: DragSource,
                         pageTitle: CanonicalTitle): DropRow[] {
  const out: DropRow[] = [];
  const skip = drag.kind === "blocks" && drag.pageTitle === pageTitle
    ? new Set(dragUids(drag)) : new Set<BlockUid>();
  const walk = (nodes: BlockNode[], depth: number) => {
    for (const n of nodes) {
      if (skip.has(n.uid)) continue;
      out.push({ uid: n.uid, depth, collapsed: n.collapsed });
      if (!n.collapsed) walk(n.children, depth + 1);
    }
  };
  walk(blocks, 0);
  return out;
}

/** Depths legal at `boundary` (the gap above rows[boundary]; rows.length =
 * after the last row), ascending. A collapsed row above admits no child
 * depth — nothing may land invisibly inside a closed subtree. No depth is
 * offered whose dragged subtree (`height` levels tall) would reach past
 * `maxLevel`; a drag too tall for any depth still gets the shallowest, and
 * the move is refused where it runs. */
export function allowedDepths(rows: DropRow[], boundary: number,
                              height = 0,
                              maxLevel = MAX_OUTLINE_DEPTH): number[] {
  const above = rows[boundary - 1];
  const below = rows[boundary];
  const reach = above ? (above.collapsed ? above.depth : above.depth + 1) : 0;
  const max = Math.min(reach, Math.max(0, maxLevel - 1 - height));
  const min = below ? below.depth : 0;
  const out: number[] = [];
  for (let d = Math.min(min, max); d <= max; d++) out.push(d);
  return out;
}

export function depthFromX(allowed: number[], offsetX: number): number {
  const raw = Math.round(offsetX / INDENT_PX);
  const lo = allowed[0];
  const hi = allowed[allowed.length - 1];
  return Math.max(lo, Math.min(hi, raw));
}

/** uid:parent pairs in depth-first order — the structural fingerprint a
 * same-position drop leaves unchanged. */
function shape(blocks: BlockNode[]): string {
  const out: string[] = [];
  const walk = (nodes: BlockNode[], parent: BlockUid | null) => {
    for (const n of nodes) {
      out.push(`${n.uid}:${parent}`);
      walk(n.children, n.uid);
    }
  };
  walk(blocks, null);
  return out.join("|");
}

/** Resolve a drop position to a move target. Returns null when the drop
 * would change nothing (same page, same position); a files drag always
 * changes something, so only a missing parent yields null. */
export function resolveDrop(blocks: BlockNode[], pageTitle: CanonicalTitle,
                            drag: DragSource,
                            position: DropPosition): DropTarget | null {
  const { boundary, depth } = position;
  const rows = dropRows(blocks, drag, pageTitle);
  let parentUid: BlockUid | null = null;
  if (depth > 0) {
    for (let i = boundary - 1; i >= 0; i--) {
      if (rows[i].depth === depth - 1) { parentUid = rows[i].uid; break; }
      if (rows[i].depth < depth - 1) return null; // no such parent here
    }
    if (parentUid === null) return null;
  }
  // first row at/after the boundary that is a visible child of parentUid:
  // insert before it. Walk until the parent's subtree region ends.
  let orderIdx: OrderIdx | null = null;
  for (let i = boundary; i < rows.length; i++) {
    if (rows[i].depth < depth) break;      // left the parent's region
    if (rows[i].depth === depth) {
      const loc = locate(blocks, rows[i].uid);
      orderIdx = loc ? loc.node.order_idx : null;
      break;
    }
  }
  if (orderIdx === null) {
    const siblings = parentUid === null
      ? blocks : locate(blocks, parentUid)?.node.children ?? [];
    const last = siblings[siblings.length - 1];
    orderIdx = last ? orderIdxAfter(last.order_idx) : FIRST_ORDER_IDX;
  }
  const target: DropTarget =
    { parent_uid: parentUid, order_idx: orderIdx, page_title: pageTitle };
  if (drag.kind === "blocks" && drag.pageTitle === pageTitle) {
    const after = applyOps(
      blocks, groupMoveOps(dragUids(drag), parentUid, orderIdx), pageTitle);
    if (shape(after) === shape(blocks)) return null;
  }
  return target;
}

export interface OutlineDndApi {
  /** The page's title now: it can have been renamed since it was shown. */
  title(): CanonicalTitle;
  /** Move a group of blocks (a multi-block selection's roots, document
   * order; a plain drag passes one uid) to the target as a contiguous run. */
  moveTo(uids: BlockUid[], target: DropTarget): void;
  /** Save the outline's pending draft; false when it may not be saved,
   * and the drop must then move nothing out of that outline. */
  flushDraft(): boolean;
  removeSubtreeLocal(uid: BlockUid): BlockNode | null;
  insertSubtreeLocal(node: BlockNode, target: DropTarget): void;
  /** Show why a drop into or out of this outline was refused. */
  refuse(notice: string): void;
}

/** Where one dragged block lands in another page. */
export interface DropSlot { uid: BlockUid; target: DropTarget }

/** The move ops for a drop onto another page, and the slot each block takes:
 * block k lands before whatever then sits at order_idx + k, which keeps the
 * run in selection order. */
export function planCrossPageDrop(
  uids: readonly BlockUid[], target: DropTarget,
): { ops: BlockOp[]; slots: DropSlot[] } {
  const slots = uids.map((uid, k) => ({
    uid, target: { ...target, order_idx: orderIdxPlus(target.order_idx, k) },
  }));
  const ops = slots.map((s): BlockOp => ({
    op: "move", uid: s.uid, parent_uid: s.target.parent_uid,
    order_idx: s.target.order_idx, page_title: s.target.page_title,
  }));
  return { ops, slots };
}

/** The inserts that repair the target outline if the move's write is rolled
 * back and re-read. A block the source outline did not hold (not mounted)
 * has nothing to replay. */
export function crossPageReplays(
  slots: readonly DropSlot[], removed: ReadonlyMap<BlockUid, BlockNode>,
): OutlineReplayAction[] {
  const replays: OutlineReplayAction[] = [];
  for (const { uid, target } of slots) {
    const node = removed.get(uid);
    if (node === undefined) continue;
    replays.push({ type: "insert-subtree", node,
                   parentUid: target.parent_uid, orderIdx: target.order_idx });
  }
  return replays;
}
