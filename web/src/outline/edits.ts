// pattern: Functional Core
// Outline edit commands: each gesture becomes the exact server op batch, the
// tree after applying it (via applyOps — the ops ARE the local mutation, so
// optimistic state can't diverge from what the server will do), and where
// focus lands. MoveOp.order_idx is "insert before the block currently at
// order_idx, counted BEFORE the moved block is removed" — order_idx values
// are always read off the tree, never array positions, because the server
// leaves gaps.
import type { BlockUid, CanonicalTitle, OrderIdx } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { BlockOp, SetHeadingOp, SetViewTypeOp } from "../api/ops";
import { type CaretOffset, snapCaret, type TextSelection } from "./keyEdits";
import { FIRST_ORDER_IDX, orderIdxAfter, orderIdxAfterLast,
         orderIdxPlus } from "./orderIdx";
import { roamTableRows } from "./roamTableRows";
import { ancestorChain, applyOps, findNode, hidesChildren, hidingAncestors,
         locate, selectableUids, selectionRoots,
         visibleNeighbor } from "./tree";

export interface FocusTarget {
  uid: BlockUid;
  cursor: CaretOffset;
}

/** Where the caret should land after adopting new text at a prior offset:
 * keep the offset, clamped to the (possibly shorter) new length. */
export function clampCaret(offset: CaretOffset, length: number): CaretOffset {
  return Math.max(0, Math.min(offset, length));
}

/** Where the caret goes back to when an edit of `shown` into `refused` is
 * refused: where the two texts first differ, which is where the refused
 * insertion began, kept off the middle of a surrogate pair in `shown`. */
export function refusedEditCaret(shown: string, refused: string,
): CaretOffset {
  const most = Math.min(shown.length, refused.length);
  let at = 0;
  while (at < most && shown.charCodeAt(at) === refused.charCodeAt(at)) at++;
  return snapCaret(shown, at);
}

export interface EditResult {
  blocks: BlockNode[];
  ops: BlockOp[];
  focus: FocusTarget | null; // null = leave focus where it is
}

function noop(blocks: BlockNode[]): EditResult {
  return { blocks, ops: [], focus: null };
}

function done(blocks: BlockNode[], pageTitle: CanonicalTitle, ops: BlockOp[],
              focus: FocusTarget | null): EditResult {
  return { blocks: applyOps(blocks, ops, pageTitle), ops, focus };
}

/** The order key that inserts immediately after siblings[position]: the
 * next sibling's order_idx (insert before it), or one past it when it's
 * last. The one place a dense sibling position converts to an order key. */
export function orderIdxAfterPosition(siblings: BlockNode[],
                                      position: number): OrderIdx {
  const next = siblings[position + 1];
  return next ? next.order_idx : orderIdxAfter(siblings[position].order_idx);
}

type MoveDirection = "up" | "down";

interface CrossParentDestination {
  parentUid: BlockUid;
  orderIdx: OrderIdx;
  expandUid: BlockUid | null;
}

/** At a sibling-list edge, preserve absolute depth by moving into the
 * previous/next sibling of the current parent. */
function crossParentDestination(
  blocks: BlockNode[],
  parent: BlockNode | null,
  direction: MoveDirection,
): CrossParentDestination | null {
  if (!parent) return null;
  const parentLoc = locate(blocks, parent.uid);
  if (!parentLoc) return null;
  const targetIndex = direction === "up"
    ? parentLoc.index - 1
    : parentLoc.index + 1;
  const target = parentLoc.siblings[targetIndex];
  if (!target) return null;
  const orderIdx = direction === "up"
    ? orderIdxAfterLast(target.children)
    : target.children[0]?.order_idx ?? FIRST_ORDER_IDX;
  return {
    parentUid: target.uid,
    orderIdx,
    expandUid: target.collapsed ? target.uid : null,
  };
}

export function splitBlock(blocks: BlockNode[], pageTitle: CanonicalTitle, uid: BlockUid,
                           caret: CaretOffset, newUid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found) return noop(blocks);
  const { node, parent, siblings, index } = found;
  const cursor = snapCaret(node.text, caret);
  if (cursor === 0 && node.text !== "") {
    // Enter at the start: push the block down by inserting an empty sibling
    // ABOVE — the existing uid keeps its text (and any ((uid)) refs to it).
    const ops: BlockOp[] = [{ op: "create", uid: newUid, page_title: pageTitle,
                              parent_uid: parent?.uid ?? null,
                              order_idx: node.order_idx, text: "" }];
    return done(blocks, pageTitle, ops, { uid, cursor: 0 });
  }
  const before = node.text.slice(0, cursor);
  const after = node.text.slice(cursor);
  const ops: BlockOp[] = [];
  if (after !== "") ops.push({ op: "update_text", uid, text: before });
  const intoChildren = node.children.length > 0 && !node.collapsed;
  ops.push({
    op: "create", uid: newUid, page_title: pageTitle,
    parent_uid: intoChildren ? uid : parent?.uid ?? null,
    order_idx: intoChildren ? node.children[0].order_idx
                            : orderIdxAfterPosition(siblings, index),
    text: after,
  });
  return done(blocks, pageTitle, ops, { uid: newUid, cursor: 0 });
}

interface SelectionSiblingRun {
  uids: BlockUid[];
  parent: BlockNode | null;
  siblings: BlockNode[];
  first: number;
}

/** Reduce selected descendants to roots, then group consecutive roots that
 * shared a parent in the original tree. All destinations are derived from
 * these original runs before any move is applied. */
function selectionSiblingRuns(blocks: BlockNode[], uids: BlockUid[]):
    SelectionSiblingRun[] | null {
  if (uids.length === 0) return [];
  if (uids.some((uid) => !locate(blocks, uid))) return null;
  const runs: SelectionSiblingRun[] = [];
  for (const uid of selectionRoots(blocks, uids)) {
    const found = locate(blocks, uid);
    if (!found) return null;
    const last = runs[runs.length - 1];
    if (last && last.siblings === found.siblings
        && found.index === last.first + last.uids.length) {
      last.uids.push(uid);
    } else {
      runs.push({
        uids: [uid], parent: found.parent,
        siblings: found.siblings, first: found.index,
      });
    }
  }
  return runs;
}

/** Indent every selected root exactly once. Complete preflight precedes op
 * generation, so one first-sibling run aborts the whole gesture and selected
 * siblings can never become one another's parent. */
export function indentSelection(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                uids: BlockUid[]): EditResult {
  const runs = selectionSiblingRuns(blocks, uids);
  if (!runs || runs.length === 0 || runs.some((run) => run.first === 0)) {
    return noop(blocks);
  }
  const ops: BlockOp[] = [];
  for (const run of runs) {
    const target = run.siblings[run.first - 1];
    if (target.collapsed) {
      ops.push({ op: "set_collapsed", uid: target.uid, collapsed: false });
    }
    ops.push(...groupMoveOps(
      run.uids, target.uid, orderIdxAfterLast(target.children),
    ));
  }
  return done(blocks, pageTitle, ops, null);
}

/** Outdent every selected root exactly once. A top-level run aborts the whole
 * gesture; otherwise each run lands consecutively after its former parent and
 * adopts the unselected siblings between it and the next run (or the end of
 * its sibling list) as children of its last block. */
export function outdentSelection(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                 uids: BlockUid[]): EditResult {
  const runs = selectionSiblingRuns(blocks, uids);
  if (!runs || runs.length === 0
      || runs.some((run) => run.parent === null)) {
    return noop(blocks);
  }
  const ops: BlockOp[] = [];
  for (const [i, run] of runs.entries()) {
    if (!run.parent) return noop(blocks);
    const parentLoc = locate(blocks, run.parent.uid);
    if (!parentLoc) return noop(blocks);
    ops.push(...groupMoveOps(run.uids, parentLoc.parent?.uid ?? null,
                             orderIdxAfterPosition(parentLoc.siblings, parentLoc.index)));
    const end = run.first + run.uids.length;
    const next = runs[i + 1];
    ops.push(...adoptTrailingOps(
      run.siblings[end - 1], run.siblings, end,
      next && next.siblings === run.siblings ? next.first
                                             : run.siblings.length));
  }
  return done(blocks, pageTitle, ops, null);
}

export function indentBlock(blocks: BlockNode[], pageTitle: CanonicalTitle,
                            uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found || found.index === 0) return noop(blocks);
  const prev = found.siblings[found.index - 1];
  const ops: BlockOp[] = [];
  if (prev.collapsed) {
    ops.push({ op: "set_collapsed", uid: prev.uid, collapsed: false });
  }
  ops.push({ op: "move", uid, parent_uid: prev.uid,
             order_idx: orderIdxAfterLast(prev.children) });
  return done(blocks, pageTitle, ops, null);
}

/** Ops that reparent siblings[from..to) under `adopter`, appended after its
 * existing children in order — outdent takes the following siblings with it,
 * so the page reads identically top-to-bottom before and after.
 * A collapsed adopter is expanded first so the adopted blocks don't silently
 * vanish into its subtree (mirrors indentBlock). */
function adoptTrailingOps(adopter: BlockNode, siblings: BlockNode[],
                          from: number, to: number): BlockOp[] {
  const adopted = siblings.slice(from, to);
  if (adopted.length === 0) return [];
  const ops: BlockOp[] = [];
  if (adopter.collapsed) {
    ops.push({ op: "set_collapsed", uid: adopter.uid, collapsed: false });
  }
  ops.push(...groupMoveOps(adopted.map((n) => n.uid), adopter.uid,
                           orderIdxAfterLast(adopter.children)));
  return ops;
}

/** Outdent lands right after its old parent and adopts its former following
 * siblings as children — the page reads identically top-to-bottom. */
export function outdentBlock(blocks: BlockNode[], pageTitle: CanonicalTitle,
                             uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found || found.parent === null) return noop(blocks);
  const parentLoc = locate(blocks, found.parent.uid);
  if (!parentLoc) return noop(blocks);
  const ops: BlockOp[] = [{
    op: "move", uid, parent_uid: parentLoc.parent?.uid ?? null,
    order_idx: orderIdxAfterPosition(parentLoc.siblings, parentLoc.index),
  }];
  ops.push(...adoptTrailingOps(found.node, found.siblings,
                               found.index + 1, found.siblings.length));
  return done(blocks, pageTitle, ops, null);
}

/** Swap `uid` with its previous sibling. Exported (not test-only): it is the
 * plain-swap primitive moveSubtreeUp delegates to when there is a previous
 * sibling to swap with, in addition to being exercised directly by tests. */
export function moveBlockUp(blocks: BlockNode[], pageTitle: CanonicalTitle,
                            uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found || found.index === 0) return noop(blocks);
  const prev = found.siblings[found.index - 1];
  const ops: BlockOp[] = [{ op: "move", uid,
                            parent_uid: found.parent?.uid ?? null,
                            order_idx: prev.order_idx }];
  return done(blocks, pageTitle, ops, null);
}

/** Mirror of moveBlockUp: swap `uid` with its next sibling. Exported (not
 * test-only) for the same reason — moveSubtreeDown delegates to it. */
export function moveBlockDown(blocks: BlockNode[], pageTitle: CanonicalTitle,
                              uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found || found.index === found.siblings.length - 1) return noop(blocks);
  const ops: BlockOp[] = [{ op: "move", uid,
                            parent_uid: found.parent?.uid ?? null,
                            order_idx: orderIdxAfterPosition(found.siblings, found.index + 1) }];
  return done(blocks, pageTitle, ops, null);
}

/** Depth-preserving move that can cross a parent boundary: a
 * previous sibling is a plain swap (delegates to moveBlockUp); otherwise, if
 * the parent has a previous sibling P, the block becomes P's LAST child —
 * same absolute depth, now inside the preceding subtree. No further escape:
 * if P doesn't exist (top-level, or parent is itself a first child), it's a
 * no-op rather than letting the block become shallower. A collapsed P is
 * expanded first (mirrors indentBlock) — otherwise the moved block would be
 * hidden and, since it stays focused, focus would be lost with it. */
export function moveSubtreeUp(blocks: BlockNode[], pageTitle: CanonicalTitle,
                              uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found) return noop(blocks);
  if (found.index > 0) return moveBlockUp(blocks, pageTitle, uid);
  const destination = crossParentDestination(blocks, found.parent, "up");
  if (!destination) return noop(blocks);
  const ops: BlockOp[] = [];
  if (destination.expandUid) {
    ops.push({
      op: "set_collapsed", uid: destination.expandUid, collapsed: false,
    });
  }
  ops.push({
    op: "move", uid, parent_uid: destination.parentUid,
    order_idx: destination.orderIdx,
  });
  return done(blocks, pageTitle, ops, null);
}

/** Mirror of moveSubtreeUp: a next sibling is a plain swap (delegates to
 * moveBlockDown); otherwise the block becomes the FIRST child of the
 * parent's next sibling N, same depth. No-op when N doesn't exist. A
 * collapsed N is expanded first, for the same reason as moveSubtreeUp's P. */
export function moveSubtreeDown(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found) return noop(blocks);
  if (found.index < found.siblings.length - 1) {
    return moveBlockDown(blocks, pageTitle, uid);
  }
  const destination = crossParentDestination(blocks, found.parent, "down");
  if (!destination) return noop(blocks);
  const ops: BlockOp[] = [];
  if (destination.expandUid) {
    ops.push({
      op: "set_collapsed", uid: destination.expandUid, collapsed: false,
    });
  }
  ops.push({
    op: "move", uid, parent_uid: destination.parentUid,
    order_idx: destination.orderIdx,
  });
  return done(blocks, pageTitle, ops, null);
}

interface SelectionRunMovePlan {
  expandUid: BlockUid | null;
  ops: BlockOp[];
}

function planSelectionRunMove(
  blocks: BlockNode[],
  run: SelectionSiblingRun,
  direction: MoveDirection,
): SelectionRunMovePlan | null {
  const last = run.first + run.uids.length - 1;
  if (direction === "up" && run.first > 0) {
    const previous = run.siblings[run.first - 1];
    return {
      expandUid: null,
      ops: [{
        op: "move", uid: previous.uid,
        parent_uid: run.parent?.uid ?? null,
        order_idx: orderIdxAfterPosition(run.siblings, last),
      }],
    };
  }
  if (direction === "down" && last < run.siblings.length - 1) {
    const next = run.siblings[last + 1];
    return {
      expandUid: null,
      ops: [{
        op: "move", uid: next.uid,
        parent_uid: run.parent?.uid ?? null,
        order_idx: run.siblings[run.first].order_idx,
      }],
    };
  }
  const destination = crossParentDestination(
    blocks, run.parent, direction,
  );
  if (!destination) return null;
  return {
    expandUid: destination.expandUid,
    ops: groupMoveOps(
      run.uids, destination.parentUid, destination.orderIdx,
    ),
  };
}

function moveSelection(
  blocks: BlockNode[],
  pageTitle: CanonicalTitle,
  uids: BlockUid[],
  direction: MoveDirection,
): EditResult {
  const runs = selectionSiblingRuns(blocks, uids);
  if (!runs || runs.length === 0) return noop(blocks);
  const plans: SelectionRunMovePlan[] = [];
  for (const run of runs) {
    const plan = planSelectionRunMove(blocks, run, direction);
    if (!plan) return noop(blocks);
    plans.push(plan);
  }

  // A run that crosses into a collapsed neighbour expands it, even when that
  // neighbour is itself a selected root, so the moved run stays visible. A
  // selected root that only moves keeps its collapsed state.
  const expanded = new Set<BlockUid>();
  const ops: BlockOp[] = [];
  for (const plan of plans) {
    if (plan.expandUid && !expanded.has(plan.expandUid)) {
      ops.push({
        op: "set_collapsed", uid: plan.expandUid, collapsed: false,
      });
      expanded.add(plan.expandUid);
    }
    ops.push(...plan.ops);
  }
  return done(blocks, pageTitle, ops, null);
}

export function moveSelectionUp(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                uids: BlockUid[]): EditResult {
  return moveSelection(blocks, pageTitle, uids, "up");
}

export function moveSelectionDown(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                  uids: BlockUid[]): EditResult {
  return moveSelection(blocks, pageTitle, uids, "down");
}

/** The op batch that moves `uids` (pre-reduced to selection roots, document
 * order) to consecutive slots starting at orderIdx under parentUid. Each op's
 * order_idx is one past the previous: applying them in sequence (client
 * applyOps and server ops_apply share the semantics) shifts non-group
 * siblings right while already-placed group members stay put, so the run
 * lands contiguously in its original order. */
export function groupMoveOps(uids: BlockUid[], parentUid: BlockUid | null,
                             orderIdx: OrderIdx): BlockOp[] {
  return uids.map((uid, k) => (
    { op: "move", uid, parent_uid: parentUid,
      order_idx: orderIdxPlus(orderIdx, k) }));
}

/** Move every listed block (a multi-block selection) to the drop target as
 * one contiguous run, preserving their relative order. Only selection roots
 * get a move op — a selected descendant travels inside its parent's subtree. */
export function moveBlocksTo(blocks: BlockNode[], pageTitle: CanonicalTitle,
                             uids: BlockUid[], parentUid: BlockUid | null,
                             orderIdx: OrderIdx): EditResult {
  const roots = selectionRoots(blocks, uids);
  if (roots.length === 0) return noop(blocks);
  return done(blocks, pageTitle, groupMoveOps(roots, parentUid, orderIdx), null);
}

/** The unselected children, in document order, of selected blocks that show
 * their children: the rows below a selection that a cascading delete of its
 * roots would take with it. A collapsed block's hidden children and a table's
 * cells are not among them; they go with their selected block. */
function strandedRows(blocks: BlockNode[], selected: Set<BlockUid>): BlockNode[] {
  const stranded: BlockNode[] = [];
  const walk = (nodes: BlockNode[], parentDeleted: boolean): void => {
    for (const n of nodes) {
      if (parentDeleted && !selected.has(n.uid)) stranded.push(n);
      else walk(n.children, selected.has(n.uid) && !hidesChildren(n)
                            && roamTableRows(n) === null);
    }
  };
  walk(blocks, false);
  return stranded;
}

/** The ops that move `stranded` (strandedRows) out of a selection starting
 * at `first`, before its delete. Each keeps its own depth, capped at one
 * under the row on screen just above the selection (0 with none), and goes
 * under that row's ancestor at the depth above it, ahead of that parent's
 * children below the selection. A table above caps them at its own depth,
 * since its children are cells. */
function strandedMoves(blocks: BlockNode[], first: BlockUid,
                       stranded: BlockNode[]): BlockOp[] {
  const order = selectableUids(blocks);
  const aboveUid = order[order.indexOf(first) - 1];
  const chain = aboveUid ? ancestorChain(blocks, aboveUid) : [];
  const above = aboveUid ? findNode(blocks, aboveUid) : null;
  const cap = above && roamTableRows(above) !== null
    ? chain.length - 1 : chain.length;
  const docIndex = new Map<BlockUid, number>();
  const depth = new Map<BlockUid, number>();
  const walk = (nodes: BlockNode[], d: number): void => {
    for (const n of nodes) {
      docIndex.set(n.uid, docIndex.size);
      depth.set(n.uid, d);
      walk(n.children, d + 1);
    }
  };
  walk(blocks, 0);
  const firstAt = docIndex.get(first) ?? 0;
  // Stranded rows' depths never rise in document order, so each depth's
  // rows are one consecutive run under one parent.
  const runs = new Map<number, BlockUid[]>();
  for (const n of stranded) {
    const d = Math.min(depth.get(n.uid) ?? 0, cap);
    runs.set(d, [...runs.get(d) ?? [], n.uid]);
  }
  const ops: BlockOp[] = [];
  for (const [d, uids] of runs) {
    const parent = d === 0 ? null : findNode(blocks, chain[d - 1]);
    const siblings = parent ? parent.children : blocks;
    const next = siblings.find((c) => (docIndex.get(c.uid) ?? 0) >= firstAt);
    if (parent && hidesChildren(parent)) {
      ops.push({ op: "set_collapsed", uid: parent.uid, collapsed: false });
    }
    ops.push(...groupMoveOps(uids, parent?.uid ?? null,
                             next ? next.order_idx : orderIdxAfterLast(siblings)));
  }
  return ops;
}

/** Delete every selected block. Only "root" uids — those with no ancestor
 * also in the selection — get an explicit delete op: deleting a block already
 * removes its whole subtree (see tree.ts applyOne), so a selected descendant
 * is cascaded away for free. An unselected row that the cascade would also
 * take is moved out first (strandedMoves). Focus falls back to the
 * visible block just before the run, then the first moved row, then the
 * sibling right after the last deleted root, else null. */
export function deleteSelection(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                uids: BlockUid[]): EditResult {
  const roots = selectionRoots(blocks, uids);
  if (roots.length === 0) return noop(blocks);
  const stranded = strandedRows(blocks, new Set(uids));
  const ops: BlockOp[] = [
    ...strandedMoves(blocks, uids[0], stranded),
    ...roots.map((uid): BlockOp => ({ op: "delete", uid })),
  ];
  const before = visibleNeighbor(blocks, uids[0], "up");
  const lastRoot = locate(blocks, roots[roots.length - 1]);
  const after = stranded[0]?.uid
    ?? lastRoot?.siblings[lastRoot.index + 1]?.uid ?? null;
  const focus =
    before ? { uid: before, cursor: findNode(blocks, before)?.text.length ?? 0 }
    : after ? { uid: after, cursor: 0 }
    : null;
  return done(blocks, pageTitle, ops, focus);
}

export function backspaceAtStart(blocks: BlockNode[], pageTitle: CanonicalTitle,
                                 uid: BlockUid): EditResult {
  const found = locate(blocks, uid);
  if (!found || found.node.children.length > 0) return noop(blocks);
  if (found.index === 0) {
    // No previous sibling to merge into, but an emptied block must still be
    // deletable: focus the parent (the block visually above), or the next
    // sibling when this is the first top-level block. focus null (sole block
    // on the page) leaves focus on the unmounting textarea, whose blur
    // clears it.
    if (found.node.text !== "") return noop(blocks);
    const next = found.siblings[1];
    const focus = found.parent
      ? { uid: found.parent.uid, cursor: found.parent.text.length }
      : next ? { uid: next.uid, cursor: 0 } : null;
    return done(blocks, pageTitle, [{ op: "delete", uid }], focus);
  }
  const prev = found.siblings[found.index - 1];
  if (prev.children.length > 0) {
    // Merging into a structured block is ambiguous; only delete-if-empty,
    // landing focus on the block that visually precedes the deleted one.
    if (found.node.text !== "") return noop(blocks);
    let target = prev;
    while (!target.collapsed && target.children.length > 0) {
      target = target.children[target.children.length - 1];
    }
    return done(blocks, pageTitle, [{ op: "delete", uid }],
                { uid: target.uid, cursor: target.text.length });
  }
  const ops: BlockOp[] = [
    { op: "update_text", uid: prev.uid, text: prev.text + found.node.text },
    { op: "delete", uid },
  ];
  return done(blocks, pageTitle, ops,
              { uid: prev.uid, cursor: prev.text.length });
}

// The three field setters are no-ops when the block already holds the
// value: an op that changes nothing would still ship, and a heading or view
// type op would re-stamp the block and add an undo step.
export function setCollapsed(blocks: BlockNode[], pageTitle: CanonicalTitle,
                             uid: BlockUid, collapsed: boolean): EditResult {
  const node = findNode(blocks, uid);
  if (!node || node.collapsed === collapsed) return noop(blocks);
  return done(blocks, pageTitle,
              [{ op: "set_collapsed", uid, collapsed }], null);
}

/** Bring `uid` on screen for a navigation to it: one batch expanding every
 * collapsed ancestor that hides it, the same set_collapsed(false) indent and
 * the moves emit before placing a block under a collapsed row. A collapsed
 * Roam table already shows its rows, so it stays collapsed. Focus stays put. */
export function revealBlock(blocks: BlockNode[], pageTitle: CanonicalTitle,
                            uid: BlockUid): EditResult {
  const hiding = hidingAncestors(blocks, uid);
  if (hiding.length === 0) return noop(blocks);
  return done(blocks, pageTitle, hiding.map((ancestor) => (
    { op: "set_collapsed", uid: ancestor, collapsed: false })), null);
}

export function setHeading(blocks: BlockNode[], pageTitle: CanonicalTitle, uid: BlockUid,
                           heading: SetHeadingOp["heading"]): EditResult {
  const node = findNode(blocks, uid);
  if (!node || (node.heading ?? null) === (heading ?? null)) return noop(blocks);
  return done(blocks, pageTitle, [{ op: "set_heading", uid, heading }], null);
}

/** A null view type renders as "document", so setting "document" over it
 * changes nothing. */
export function setViewType(blocks: BlockNode[], pageTitle: CanonicalTitle,
                            uid: BlockUid,
                            viewType: SetViewTypeOp["view_type"]): EditResult {
  const node = findNode(blocks, uid);
  if (!node || (node.view_type ?? "document") === viewType) return noop(blocks);
  return done(blocks, pageTitle,
              [{ op: "set_view_type", uid, view_type: viewType }], null);
}

/** The focus this tree can show: null when the block is gone; its nearest
 * visible ancestor (the outermost one that hides its children), caret at the
 * end of its text, when the block is hidden; otherwise the same block with
 * its caret clamped to the text and moved off the middle of a surrogate pair.
 * A focus that already holds comes back as the same object. */
export function validateOutlineFocus(
  focus: FocusTarget | null,
  blocks: BlockNode[],
): FocusTarget | null {
  if (!focus) return null;
  let siblings = blocks;
  for (const uid of ancestorChain(blocks, focus.uid)) {
    // The chain is a root-to-block path through this tree, so each uid is
    // among the children of the one before it.
    const node = siblings.find((n) => n.uid === uid)!;
    if (uid === focus.uid) {
      // Snapped as well as clamped: a caret kept across a remote edit or
      // restored by undo can land inside a surrogate pair, where typing
      // would leave both halves lone (saved as U+FFFD).
      const cursor = snapCaret(node.text, clampCaret(focus.cursor, node.text.length));
      return cursor === focus.cursor ? focus : { uid, cursor };
    }
    if (hidesChildren(node)) return { uid, cursor: node.text.length };
    siblings = node.children;
  }
  return null;
}

/** Splice markdown (a /goodlinks or /link-local-file attribute) into a block's
 * text at the recorded caret, clamped to the current length (the user may have
 * kept typing during a slow upload). Returns the new text plus the caret
 * placed after the insertion. */
export function spliceUploadedMarkdown(
  text: string,
  requestedOffset: number,
  markdown: string,
): TextSelection {
  const at = snapCaret(text, Math.min(requestedOffset, text.length));
  const spliced = text.slice(0, at) + markdown + text.slice(at);
  const caret = at + markdown.length;
  return { text: spliced, selStart: caret, selEnd: caret };
}
