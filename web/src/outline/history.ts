// pattern: Functional Core
// Undo/redo history. invertOps turns a forward op batch into
// the batch that reverses it, computed against the pre-edit tree by
// simulating each op in sequence (via applyOpInPlace, the op semantics the
// editor's applyOps uses, so inversion can never disagree with what the ops
// actually did). set_collapsed is view state and is never inverted — EXCEPT
// that recreating a deleted subtree restores collapsed flags, which is
// content fidelity, not a view toggle. A null return means "not invertible
// from this tree" (e.g. a cross-page move); callers record nothing.
//
// A placement (create, move) shifts every sibling at or after its key up, and
// nothing shifts keys down, so a replayed batch can restore positions but not
// keys: after any undo, and after any other device's edit, a recorded
// order_idx may name a different slot than it did. Two rules follow.
// - Within a batch, invertOps plans each op's inverse against the tree the
//   inverses replayed before it leave, newest op first.
// - Across replays, a placement's key is never trusted on its own. Each one
//   records its anchor: the sibling it landed directly in front of, or "last"
//   when it landed after every sibling. Replay re-keys it against the live
//   tree to land in front of that same sibling (resolveAnchors), keeping the
//   recorded key when it already does. When the anchor has left the parent
//   (deleted, moved elsewhere), the recorded key stands. Anchoring on the
//   following sibling matches the op's own contract, which inserts in front
//   of whatever holds its key, so blocks another device added meanwhile stay
//   where that device put them, relative to their own neighbours. When
//   another device moved the anchor elsewhere among the same siblings, the
//   replayed block follows the anchor there.
//
// A text is not trusted either. An update_text records the text that it was
// made on, and replay makes the same edit on the text the block has by then
// (carryEdit.ts), so what something else changed since stays.
//
// A replay then records what it did as the entry's other half (replayedEntry):
// the edit's own texts are not those that it found and left.
import type { BlockUid, OrderIdx, Sha256Hex, CanonicalTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { BlockOp, CreateOp, MoveOp } from "../api/ops";
import { sha256Hex } from "../replica/sha256";
import { carryEdit, type CarriedEdit } from "./carryEdit";
import type { FocusTarget } from "./edits";
import { orderIdxAfter, orderIdxAfterLast } from "./orderIdx";
import { applyOpInPlace, cloneTree, locate, findNode,
         type Located } from "./tree";

/** Where a placement put its block, read off the tree it was applied to:
 * directly in front of the sibling `before`, or after every sibling (null). */
export interface PlacementAnchor { before: BlockUid | null }

/** The text that an update_text replaced. */
export interface TextAnchor { was: string }

export type OpAnchor = PlacementAnchor | TextAnchor;

/** One slot per op of a batch. An op whose slot is null or missing replays as
 * recorded. */
export type BatchAnchors = readonly (OpAnchor | null)[];

export type ReplayKind = "undo" | "redo";

export interface HistoryEntry {
  pageTitle: CanonicalTitle;
  ops: BlockOp[];       // forward batch (redo replays this)
  inverse: BlockOp[];   // undo batch
  /** `ops` anchored on the pre-edit tree, `inverse` on the tree `ops` left. */
  anchors: { ops: BatchAnchors; inverse: BatchAnchors };
  /** Assets the upload behind this entry freshly created (not dedup hits);
   * the ones released when the entry is undone, which also clears redo. */
  freshAssets: readonly Sha256Hex[];
  focusBefore: FocusTarget | null;
  focusAfter: FocusTarget | null;
}

/** The siblings a create or move would land among on this page, the placed
 * block itself left out; null when the op places nothing in this tree. */
function placementSiblings(tree: BlockNode[], pageTitle: CanonicalTitle,
                           op: CreateOp | MoveOp): BlockNode[] | null {
  if (op.op === "create") {
    if (op.page_title !== pageTitle) return null;
  } else {
    // a move off this page, or of a block this tree lacks, places nothing here
    if (op.page_title != null && op.page_title !== pageTitle) return null;
    if (!locate(tree, op.uid)) return null;
  }
  const parentUid = op.parent_uid ?? null;
  const siblings = parentUid === null ? tree : findNode(tree, parentUid)?.children;
  return siblings ? siblings.filter((s) => s.uid !== op.uid) : null;
}

const isPlacement = (op: BlockOp): op is CreateOp | MoveOp =>
  op.op === "create" || op.op === "move";

/** Anchors `ops` while applying them to `tree`, which this mutates. A
 * placement lands in front of the first sibling at or past its key. */
function anchorBatch(tree: BlockNode[], pageTitle: CanonicalTitle,
                     ops: readonly BlockOp[]): (OpAnchor | null)[] {
  return ops.map((op) => {
    let anchor: OpAnchor | null = null;
    if (op.op === "update_text") {
      const node = findNode(tree, op.uid);
      if (node) anchor = { was: node.text };
    } else if (isPlacement(op)) {
      const siblings = placementSiblings(tree, pageTitle, op);
      if (siblings) {
        anchor = { before: siblings.find((s) => s.order_idx >= op.order_idx)?.uid ?? null };
      }
    }
    applyOpInPlace(tree, op, pageTitle);
    return anchor;
  });
}

/** anchorBatch for a batch and its inverse that place nothing, as typing
 * does: only texts change, so no tree need be cloned. */
function anchorTexts(pre: BlockNode[], batches: readonly (readonly BlockOp[])[],
): (OpAnchor | null)[][] {
  const texts = new Map<BlockUid, string>();
  return batches.map((ops) => ops.map((op) => {
    if (op.op !== "update_text") return null;
    const was = texts.get(op.uid) ?? findNode(pre, op.uid)?.text;
    texts.set(op.uid, op.text);
    return was === undefined ? null : { was };
  }));
}

/** The anchors a history entry records: `ops` read off `pre`, `inverse` off
 * the tree `ops` leave. */
export function historyAnchors(pre: BlockNode[], pageTitle: CanonicalTitle,
                               ops: readonly BlockOp[],
                               inverse: readonly BlockOp[]): HistoryEntry["anchors"] {
  if (!ops.some(isPlacement) && !inverse.some(isPlacement)) {
    const [forward, back] = anchorTexts(pre, [ops, inverse]);
    return { ops: forward, inverse: back };
  }
  const tree = cloneTree(pre);
  const forward = anchorBatch(tree, pageTitle, ops);
  return { ops: forward, inverse: anchorBatch(tree, pageTitle, inverse) };
}

/** A batch as it replays onto a page. */
export interface ResolvedBatch {
  ops: BlockOp[];
  /** For each block whose text it puts back, how its caret moves. */
  carets: ReadonlyMap<BlockUid, CarriedEdit["at"]>;
}

/** `batch` made to replay onto `live`, or onto a page that could not be read
 * when that is null. Each anchored placement lands in front of its anchor (or
 * last), keeping its recorded key when that already does, and keeping it too
 * when the anchor is no longer among the target parent's children. Each text
 * edit is made on the text the block has. Ops are resolved in sequence, each
 * against the tree the ones before it leave. Null when one of the texts was
 * changed again where the edit changed it: the later words stay, and a step
 * is made whole or not at all. */
export function resolveAnchors(live: BlockNode[] | null,
                               pageTitle: CanonicalTitle,
                               batch: readonly BlockOp[],
                               anchors: BatchAnchors): ResolvedBatch | null {
  const carets = new Map<BlockUid, CarriedEdit["at"]>();
  if (!anchors.some((a) => a)) return { ops: [...batch], carets };
  const tree = live && cloneTree(live);
  const isBack = new Set(batch.map((op) => op.op === "update_text"
    && findNode(live ?? [], op.uid)?.text === textLeft(batch, op.uid)
    ? op.uid : null));
  const ops: BlockOp[] = [];
  for (const [i, op] of batch.entries()) {
    const anchor = anchors[i] ?? null;
    let resolved = op;
    if (op.op === "update_text") {
      const node = tree && findNode(tree, op.uid);
      if (anchor && "was" in anchor) {
        if (node) {
          // The last of the batch's texts may be there already, as when the
          // server refused the step: its parts would each be made again.
          const last = isBack.has(op.uid) ? node.text : op.text;
          const carried = carryEdit(anchor.was, last, node.text);
          if (!carried) return null;
          resolved = { ...op, text: carried.text };
          carets.set(op.uid, carried.at);
        } else {
          // Not read, or not on this page: another device may have moved it
          // to one where it was changed. The server keeps a copy of a text
          // that this hash is not of.
          resolved = { ...op, base_text_hash: sha256Hex(anchor.was),
                       page_title: pageTitle };
        }
      }
    } else if (tree && anchor && "before" in anchor) {
      resolved = anchoredOp(tree, pageTitle, op, anchor);
    }
    if (tree) applyOpInPlace(tree, resolved, pageTitle);
    ops.push(resolved);
  }
  return { ops, carets };
}

/** What a replay of one kind makes, and where it leaves the caret. */
interface Half {
  batch: BlockOp[];
  anchors: BatchAnchors;
  focus: FocusTarget | null;
}

export function halfOf(entry: HistoryEntry, kind: ReplayKind): Half {
  return kind === "undo"
    ? { batch: entry.inverse, anchors: entry.anchors.inverse,
        focus: entry.focusBefore }
    : { batch: entry.ops, anchors: entry.anchors.ops, focus: entry.focusAfter };
}

/** The text that `ops` leave the block with. */
function textLeft(ops: readonly BlockOp[],
                  uid: BlockUid | undefined): string | undefined {
  const op = ops.filter((o) => (o.op === "update_text" || o.op === "create")
    && o.uid === uid).at(-1);
  return op && "text" in op ? op.text : undefined;
}

/** `half` made of these ops, with its caret at the same words. */
function halfWith(half: Half, ops: readonly [BlockOp, OpAnchor | null][]): Half {
  const batch = ops.map(([op]) => op);
  const { focus } = half;
  const [was, is] = [half.batch, batch].map((b) => textLeft(b, focus?.uid));
  return { batch, anchors: ops.map(([, anchor]) => anchor),
           focus: focus && was !== undefined && is !== undefined
             ? { ...focus, cursor: carryEdit(was, was, is)?.at(focus.cursor)
                 ?? is.length }
             : focus };
}

type TextAt = (uid: BlockUid) => string | undefined;

/** `half` as it takes each text from `was` to `is`, where both have one. */
function halfBetween(half: Half, was: TextAt, is: TextAt): Half {
  const done = new Set<BlockUid>();
  return halfWith(half, half.batch.map((op, i) => {
    const [from, to] = op.op === "update_text"
      ? [was(op.uid), is(op.uid)] : [];
    if (op.op !== "update_text" || from === undefined || to === undefined) {
      return [op, half.anchors[i]];
    }
    const anchor = { was: done.has(op.uid) ? to : from };
    done.add(op.uid);
    return [{ ...op, text: to }, anchor];
  }));
}

/** `entry` once a replay of `kind` was made on `live` as `resolved`: its texts
 * are those that this found and left, and the other half gives back what it
 * found. Moves stay as recorded, since they go by the block they are in front
 * of. When `resolved` has a part that did nothing to this page, all does but
 * the texts of the blocks that are there. */
export function replayedEntry(entry: HistoryEntry, kind: ReplayKind,
                              live: BlockNode[],
                              resolved: readonly BlockOp[]): HistoryEntry {
  const { pageTitle } = entry;
  const back = invertOps(live, pageTitle, resolved);
  const done = halfOf(entry, kind);
  const other = halfOf(entry, kind === "undo" ? "redo" : "undo");
  const withHalves = (did: Half, next: Half): HistoryEntry => {
    const [undo, redo] = kind === "undo" ? [did, next] : [next, did];
    return { ...entry, inverse: undo.batch, ops: redo.batch,
             anchors: { inverse: undo.anchors, ops: redo.anchors },
             focusBefore: undo.focus, focusAfter: redo.focus };
  };
  if (back === null) {
    const found: TextAt = (uid) => findNode(live, uid)?.text;
    const left: TextAt = (uid) => textLeft(resolved, uid);
    return withHalves(halfBetween(done, found, left),
                      halfBetween(other, left, found));
  }
  const read = historyAnchors(live, pageTitle, resolved, back);
  const did = halfWith(done, done.batch.map((op, i) =>
    op.op === "update_text" ? [resolved[i], read.ops[i]]
      : [op, done.anchors[i]]));

  const recreated = new Set(back.map((op) => op.op === "create" && op.uid));
  // invertOps leaves these out, and a redo may need them.
  const ops: [BlockOp, OpAnchor | null][] = other.batch.filter((op) =>
    op.op === "create_page" || (op.op === "set_collapsed"
      && !recreated.has(op.uid) && findNode(live, op.uid)))
    .map((op) => [op, null]);
  back.forEach((op, i) => {
    const at = other.batch.findIndex((o) =>
      o.op === op.op && "uid" in o && "uid" in op && o.uid === op.uid);
    if (op.op === "move" && at >= 0) {
      ops.push([other.batch[at], other.anchors[at]]);
    // One not recorded goes with the block that it is under.
    } else if (op.op !== "delete" || at >= 0) ops.push([op, read.inverse[i]]);
  });
  return withHalves(did, halfWith(other, ops));
}

function anchoredOp(tree: BlockNode[], pageTitle: CanonicalTitle, op: BlockOp,
                    anchor: PlacementAnchor): BlockOp {
  if (!isPlacement(op)) return op;
  const siblings = placementSiblings(tree, pageTitle, op);
  if (siblings === null) return op;
  const at = anchor.before === null
    ? siblings.length : siblings.findIndex((s) => s.uid === anchor.before);
  if (at < 0) return op;
  const prev = siblings[at - 1];
  const next = siblings[at];
  if ((!prev || prev.order_idx < op.order_idx)
      && (!next || op.order_idx <= next.order_idx)) {
    return op;
  }
  return { ...op, order_idx: next ? next.order_idx : orderIdxAfterLast(siblings) };
}

export function invertOps(blocks: BlockNode[], pageTitle: CanonicalTitle,
                          ops: readonly BlockOp[]): BlockOp[] | null {
  if (ops.length === 0) return [];
  // One working clone, mutated in place: a forward pass reads what each op's
  // inverse needs before applying it, then a backward pass plans the groups
  // on the tree the batch left. A paste-sized batch costs one clone, not one
  // per op.
  const tree = cloneTree(blocks);
  const undos: Undo[] = [];
  for (const op of ops) {
    const undo = readUndo(tree, pageTitle, op);
    if (undo === null) return null;
    undos.push(undo);
    applyOpInPlace(tree, op, pageTitle);
  }
  // One inverse GROUP per forward op, newest op's group first: groups are
  // reversed as units so a delete's recreate ops keep their
  // parent-before-child internal order. Undo applies them in that order, so
  // each group is planned against the tree the groups before it leave.
  const groups: BlockOp[][] = [];
  for (let i = undos.length - 1; i >= 0; i--) {
    const group = inverseGroup(tree, pageTitle, undos[i]);
    groups.push(group);
    if (i > 0) for (const op of group) applyOpInPlace(tree, op, pageTitle);
  }
  return groups.flat();
}

/** Where a block sat before the op that moved or deleted it. */
interface Slot {
  parentUid: BlockUid | null;
  prevUid: BlockUid | null;
  orderIdx: OrderIdx;
}

/** What one op's inverse needs, read off the tree just before the op applied:
 * plain values, and for a delete the subtree it detaches, so applying later
 * ops in place cannot change it. */
type Undo =
  | { kind: "fixed"; ops: BlockOp[] }
  | { kind: "move"; uid: BlockUid; slot: Slot }
  | { kind: "recreate"; node: BlockNode; slot: Slot };

const slotOf = (found: Located): Slot => ({
  parentUid: found.parent?.uid ?? null,
  prevUid: found.siblings[found.index - 1]?.uid ?? null,
  orderIdx: found.node.order_idx,
});

/** The order_idx that puts a block back right after the previous sibling it
 * had in `slot`, placed into `now`. Its old key when that still lies past the
 * previous sibling, so an undo that disturbed nothing restores keys exactly;
 * otherwise a shift moved that sibling onto or past the old key, and the old
 * key would land the block in front of it. Keys only ever shift up, so the
 * old next sibling still sits at or past whichever key this picks. */
function restoredOrderIdx(now: BlockNode[], slot: Slot): OrderIdx {
  const prevNow = slot.prevUid ? findNode(now, slot.prevUid) : null;
  return prevNow && prevNow.order_idx >= slot.orderIdx
    ? orderIdxAfter(prevNow.order_idx) : slot.orderIdx;
}

/** `tree` is the forward op's input; null = not invertible from it. */
function readUndo(tree: BlockNode[], pageTitle: CanonicalTitle,
                  op: BlockOp): Undo | null {
  const fixed = (ops: BlockOp[]): Undo => ({ kind: "fixed", ops });
  switch (op.op) {
    case "create_page":
      return fixed([]); // additive and harmless; nothing to undo
    case "set_collapsed":
      return fixed([]); // view state: never undone (spec)
    case "create":
      return op.page_title === pageTitle
        ? fixed([{ op: "delete", uid: op.uid }]) : null;
    case "update_text": {
      const node = findNode(tree, op.uid);
      return node
        ? fixed([{ op: "update_text", uid: op.uid, text: node.text }]) : null;
    }
    case "set_heading": {
      const node = findNode(tree, op.uid);
      return node
        ? fixed([{ op: "set_heading", uid: op.uid, heading: node.heading }]) : null;
    }
    case "set_view_type": {
      const node = findNode(tree, op.uid);
      // view_type null means "default"; the op can't express null, so restore
      // the effective default — renders identically.
      return node ? fixed([{ op: "set_view_type", uid: op.uid,
                             view_type: node.view_type ?? "document" }]) : null;
    }
    case "move": {
      if (op.page_title != null && op.page_title !== pageTitle) return null;
      const found = locate(tree, op.uid);
      if (!found) return null; // arriving from another page: not invertible here
      return { kind: "move", uid: op.uid, slot: slotOf(found) };
    }
    case "delete": {
      const found = locate(tree, op.uid);
      return found ? { kind: "recreate", node: found.node, slot: slotOf(found) } : null;
    }
  }
}

/** `now` is the tree the group will be applied to — position-equal to the
 * op's output, keys possibly shifted. */
function inverseGroup(now: BlockNode[], pageTitle: CanonicalTitle, undo: Undo): BlockOp[] {
  if (undo.kind === "fixed") return undo.ops;
  if (undo.kind === "move") {
    return [{ op: "move", uid: undo.uid, parent_uid: undo.slot.parentUid,
              order_idx: restoredOrderIdx(now, undo.slot) }];
  }
  const creates: BlockOp[] = [];
  const collapses: BlockOp[] = [];
  // only the root lands among existing siblings; the rest are recreated
  // into parents this group creates, so their own keys are free
  const walk = (node: BlockNode, parentUid: BlockUid | null,
                orderIdx: OrderIdx): void => {
    creates.push({ op: "create", uid: node.uid, page_title: pageTitle,
                   parent_uid: parentUid, order_idx: orderIdx,
                   text: node.text, heading: node.heading,
                   view_type: node.view_type });
    if (node.collapsed) {
      collapses.push({ op: "set_collapsed", uid: node.uid, collapsed: true });
    }
    for (const child of node.children) {
      walk(child, node.uid, child.order_idx);
    }
  };
  walk(undo.node, undo.slot.parentUid, restoredOrderIdx(now, undo.slot));
  return [...creates, ...collapses];
}

/** Two stacks of entries, whatever a replay of one does. */
export interface HistoryState<E extends Undoable = HistoryEntry> {
  undo: E[];
  redo: E[];
}

export interface Undoable {
  /** Files that undoing it deletes, so that it cannot be redone. */
  freshAssets: readonly Sha256Hex[];
}

export const HISTORY_CAP = 100;

export function emptyHistory<
  E extends Undoable = HistoryEntry,
>(): HistoryState<E> {
  return { undo: [], redo: [] };
}

export function recordEntry<E extends Undoable>(
  state: HistoryState<E>, entry: E,
): HistoryState<E> {
  return { undo: [...state.undo, entry].slice(-HISTORY_CAP), redo: [] };
}

export function takeUndo<E extends Undoable>(state: HistoryState<E>):
    { state: HistoryState<E>; entry: E | null } {
  const entry = state.undo[state.undo.length - 1] ?? null;
  if (!entry) return { state, entry: null };
  // Undoing an upload is final: its file is deleted, so redo could not
  // restore it. Redo entries from earlier undos go with it.
  const redo = entry.freshAssets.length > 0 ? [] : [...state.redo, entry];
  return { state: { undo: state.undo.slice(0, -1), redo }, entry };
}

/** What an upload's undo took off redo, back there since it sent nothing:
 * below what was undone after it. */
export function restoreCleared<E extends Undoable>(
  state: HistoryState<E>, cleared: readonly E[],
): HistoryState<E> {
  return { ...state, redo: [...cleared, ...state.redo] };
}

export function takeRedo<E extends Undoable>(state: HistoryState<E>):
    { state: HistoryState<E>; entry: E | null } {
  const entry = state.redo[state.redo.length - 1] ?? null;
  if (!entry) return { state, entry: null };
  return {
    state: { undo: [...state.undo, entry], redo: state.redo.slice(0, -1) },
    entry,
  };
}

const without = <E>(stack: readonly E[], entry: E): E[] =>
  stack.filter((e) => e !== entry);

/** `entry` in neither stack: there is nothing of it to undo or redo. */
export function dropEntry<E extends Undoable>(
  state: HistoryState<E>, entry: E,
): HistoryState<E> {
  return { undo: without(state.undo, entry), redo: without(state.redo, entry) };
}

/** takeUndo of an entry that need not be the newest; null when it is not
 * there to undo. */
export function takeUndoOf<E extends Undoable>(
  state: HistoryState<E>, entry: E,
): HistoryState<E> | null {
  if (!state.undo.includes(entry)) return null;
  const { undo, redo } = dropEntry(state, entry);
  return { undo, redo: [...redo, entry] };
}

/** Puts `entry`, whose replay was refused, back on the `kind` stack, below
 * the first entry that `isAbove` it. */
export function restoreEntry<E extends Undoable>(
  state: HistoryState<E>, entry: E, kind: "undo" | "redo",
  isAbove: (e: E) => boolean,
): HistoryState<E> {
  const dropped = dropEntry(state, entry);
  const stack = dropped[kind];
  const above = stack.findIndex(isAbove);
  const at = above < 0 ? stack.length : above;
  return { ...dropped, [kind]:
    [...stack.slice(0, at), entry, ...stack.slice(at)].slice(-HISTORY_CAP) };
}
