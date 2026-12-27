// pattern: Functional Core
// Drives the real outline commands from abstract descriptors through the
// cores useOutline.run and undoManager run (outline/command.ts): a typed
// draft is held until the next command flushes it, joining that command's
// batch only under the FOLDS_DRAFT rule below (otherwise it lands as its own
// entry first), and undo or redo flushes the draft as its own entry before
// replaying anything. A command the editor refuses applies nothing of its
// own, as in the editor, and its step keeps the batch a client without the
// guard would have sent (unguardedBatches); a refused undo or redo throws,
// since every entry replayed here was accepted once.
import type { BlockUid } from "../../api/brands";
import type { BlockOp, SetViewTypeOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { stampBaseTextHashes } from "../../outline/baseTextHash";
import { planCommand, planReplay } from "../../outline/command";
import { selectedUids, selectionDragUids,
         type BlockSelection } from "../../outline/blockSelection";
import { allowedDepths, dropRows, resolveDrop, type DragSource,
         type DropPosition } from "../../outline/dnd";
import { backspaceAtStart, deleteSelection, indentBlock, indentSelection,
         moveBlocksTo, moveBlockDown, moveBlockUp, moveSelectionDown,
         moveSelectionUp, moveSubtreeDown, moveSubtreeUp, outdentBlock,
         outdentSelection, setCollapsed, setHeading, setViewType, splitBlock,
         validateOutlineFocus, type EditResult,
         type FocusTarget } from "../../outline/edits";
import { emptyHistory, invertOps, recordEntry, takeRedo, takeUndo,
         type HistoryEntry, type HistoryState } from "../../outline/history";
import { openDraft, type PendingDraft } from "../../outline/draft";
import { forRedo, forUndo, noteOwnOps,
         type OwnBlocks } from "../../outline/ownText";
import { isOutlinePaste, planOutlinePaste,
         type PastedNode } from "../../outline/paste";
import { applyOps, findNode, visibleUids } from "../../outline/tree";
import { PAGE_TITLE, renderForest, type Command } from "./arbitraries";
import { readingRows, type Row } from "./reading";
import { uidOf } from "../../test-helpers";

/** The concrete inputs a command resolved to against the tree it ran on. */
export type Resolved =
  | { kind: "type"; uid: BlockUid; text: string }
  | { kind: "split"; uid: BlockUid; caret: number; fresh: BlockUid }
  | { kind: "backspace" | "indent" | "outdent" | "moveUp" | "moveDown" | "subtreeUp" | "subtreeDown"; uid: BlockUid }
  | { kind: "indentSel" | "outdentSel" | "selUp" | "selDown" | "deleteSel"; uids: BlockUid[] } // selectedUids order
  | { kind: "drop"; uids: BlockUid[]; position: DropPosition } // dragged roots, document order
  | { kind: "paste"; uid: BlockUid; from: number; to: number; forest: PastedNode[]; text: string; fresh: BlockUid[] }
  | { kind: "collapse"; uid: BlockUid; value: boolean }
  | { kind: "heading"; uid: BlockUid; value: BlockNode["heading"] }
  | { kind: "viewType"; uid: BlockUid; value: SetViewTypeOp["view_type"] };

export interface Step {
  command: Command;
  /** null for undo/redo and for a command with no visible row. */
  resolved: Resolved | null;
  /** The tree the command ran on (after any draft flush). */
  base: BlockNode[];
  after: BlockNode[];
  /** The command's ops, not the flushed text op; for undo/redo, the batch as
   * replayed, placements re-keyed against `base`. */
  ops: BlockOp[];
  focus: FocusTarget | null;
  /** invertOps over the recorded batch, against the pre-flush tree: it undoes a
   * folded draft too, so applyOps(after, inverse) gives that tree, not `base`.
   * null = not invertible. */
  inverse: BlockOp[] | null;
  /** For undo/redo: the rows the entry should restore. */
  /** For undo/redo, the batch as sent. */
  sent?: BlockOp[];
  undo?: { expectedRows: Row[] };
  /** For a command the editor refused: its notice. */
  refused?: string;
  /** For a command the editor refused: the batch it would have sent without
   * the guard, the draft's text ops first, which the editor never sends and
   * the outline checks ignore. `at` is where it would have gone among
   * Run.batches. */
  refusedBatch?: WireBatch & { at: number };
}

/** The command functions a teeth check swaps for deliberately wrong
 * versions. */
export interface Seam {
  outdentBlock: typeof outdentBlock;
  moveBlockDown: typeof moveBlockDown;
  planOutlinePaste: typeof planOutlinePaste;
  deleteSelection: typeof deleteSelection;
}

export const REAL: Seam = {
  outdentBlock, moveBlockDown, planOutlinePaste, deleteSelection,
};

/** One request the editor would send: the ops as stamped on the wire, with the
 * tree they were computed against and the tree the editor shows after. */
export interface WireBatch {
  pre: BlockNode[];
  ops: BlockOp[];
  after: BlockNode[];
  /** Set on a batch the editor refused to send: its notice. */
  refused?: string;
}

export interface RunOptions { seam?: Seam; mintPrefix?: string }

export interface Run {
  steps: Step[];
  /** Every batch the editor would send, in send order. */
  batches: WireBatch[];
  /** The tree after the final draft flush. */
  end: BlockNode[];
  history: HistoryState;
  /** What the editor knows by then of the blocks it made. */
  own: OwnBlocks;
  /** The rows after the newest recorded entry (the start's when none was),
   * taken when it was recorded: what redoing every entry should restore.
   * Undo and redo only move entries between the stacks, so it stays the
   * newest whether it now tops the undo stack or bottoms the redo stack. */
  newest: Row[];
}

interface EntryRows { before: Row[]; after: Row[] }

const noop = (b: BlockNode[]): EditResult => ({ blocks: b, ops: [], focus: null });

// Keyboard commands fired from the focused textarea: only these reach run()
// with the draft still pending, so only these fold it into their batch. Any
// other gesture flushes it as its own entry first: a command on another block
// needs focus there (onFocusBlock, onArrow), a selection starts with
// onStartBlockSelection/onSelectBlock, and a chevron, block-menu or drag-handle
// click blurs the textarea (onBlurBlock), each of which calls flushNow. Those
// same gestures set the focus the next history entry records: null after a
// selection start or a blur, the target block after a focus change.
const FOLDS_DRAFT = new Set<Command["kind"]>([
  "split", "backspace", "indent", "outdent", "moveUp", "moveDown", "subtreeUp",
  "subtreeDown", "paste", "heading",
]);

function countNodes(forest: readonly PastedNode[]): number {
  return forest.reduce((n, p) => n + 1 + countNodes(p.children), 0);
}

/** Replays a history entry through planReplay, as undoManager does, onto
 * `tree`; every replay goes through here. `blocks` is the tree it leaves,
 * `ops` the batch as applied after re-keying, `wireOps` as sent. */
export function replayEntry(tree: BlockNode[], entry: HistoryEntry,
                            direction: "undo" | "redo", blocks: OwnBlocks):
    { blocks: BlockNode[]; ops: BlockOp[]; wireOps: BlockOp[] } {
  const undoing = direction === "undo";
  const plan = planReplay(tree, undoing ? entry.inverse : entry.ops,
                          undoing ? entry.anchors.inverse : entry.anchors.ops, PAGE_TITLE,
                          null, { blocks, textOf: undoing ? forUndo : forRedo });
  if (plan.refusal !== null) throw new Error(`runner: replay refused (${String(plan.refusal)})`);
  if (plan.next === null) throw new Error("runner: a replay onto a tree left none");
  return { blocks: plan.next, ops: plan.resolved, wireOps: plan.wireOps };
}

/** The batches a client without the editor's guard would send: the
 * editor's up to its first refused command, then the batch that command
 * would have sent, marked refused. Nothing after it: every later batch was
 * planned on a tree that kept the refusal. */
export function unguardedBatches(run: Run): WireBatch[] {
  for (const step of run.steps) {
    const refused = step.refusedBatch;
    if (refused === undefined) continue;
    const { at, ...batch } = refused;
    return [...run.batches.slice(0, at), { ...batch, refused: step.refused }];
  }
  return run.batches;
}

export function runSequence(start: BlockNode[], commands: readonly Command[],
                            seamOrOptions: Seam | RunOptions = REAL): Run {
  const options: RunOptions = "outdentBlock" in seamOrOptions ? { seam: seamOrOptions } : seamOrOptions;
  const seam = options.seam ?? REAL;
  const prefix = options.mintPrefix ?? "tuid-n";
  const batches: WireBatch[] = [];
  let tree = start;
  let draft: PendingDraft | null = null;
  let history = emptyHistory();
  let focus: FocusTarget | null = null;
  let minted = 0;
  const own: OwnBlocks = new Map();
  // Entries are the same objects through takeUndo/takeRedo, so the rows each
  // entry should restore ride alongside without a second stack to keep in step.
  const entryRows = new Map<HistoryEntry, EntryRows>();
  let newest = readingRows(start);
  const steps: Step[] = [];
  const mint = (): BlockUid => uidOf(`${prefix}${minted++}`);

  /** What the editor shows: the committed tree with the draft typed over it. */
  const displayed = (): BlockNode[] =>
    draft && findNode(tree, draft.uid)
      ? applyOps(tree, [{ op: "update_text", uid: draft.uid, text: draft.text }], PAGE_TITLE)
      : tree;

  /** useOutline.run: flush the draft into the command's batch and record
   * the batch's history entry, both as planCommand plans them. */
  const run = (fn: (b: BlockNode[]) => EditResult) => {
    const pre = tree;
    // fn runs once: a paste hands out its fresh uids as it is called.
    const ran: { result: EditResult | null } = { result: null };
    const plan = planCommand(pre, draft, (b) => (ran.result = fn(b)), PAGE_TITLE, focus, []);
    draft = null;
    const refusedBatch = plan.verdict.kind === "refused" && ran.result !== null
      ? { pre, at: batches.length, after: ran.result.blocks,
          ops: stampBaseTextHashes(pre, PAGE_TITLE, [...plan.wireOps, ...ran.result.ops]) }
      : null;
    if (plan.wireOps.length > 0) {
      tree = plan.next;
      batches.push({ pre, ops: plan.wireOps, after: plan.next });
      noteOwnOps(own, plan.wireOps, null);
    }
    if (plan.entry) {
      history = recordEntry(history, plan.entry);
      newest = readingRows(plan.next);
      entryRows.set(plan.entry, { before: readingRows(pre), after: newest });
    }
    if (plan.focus) focus = plan.focus;
    return { plan, refusedBatch };
  };

  const flushNow = () => { run(noop); };
  // Functions, not reads of `draft` and `focus`: the closures above reassign
  // them, which the loop's narrowing cannot see.
  const heldUid = (): BlockUid | null => draft?.uid ?? null;
  const focusedUid = (): BlockUid | null => focus?.uid ?? null;

  const replay = (command: Command & { kind: "undo" | "redo" }): Step => {
    flushNow();
    const base = tree;
    const { state, entry } = command.kind === "undo" ? takeUndo(history) : takeRedo(history);
    history = state;
    if (!entry) {
      return { command, resolved: null, base, after: base, ops: [], focus: null, inverse: [],
               undo: { expectedRows: readingRows(base) } };
    }
    const undoing = command.kind === "undo";
    const replayed = replayEntry(base, entry, command.kind, own);
    tree = replayed.blocks;
    batches.push({ pre: base, ops: replayed.wireOps, after: tree });
    noteOwnOps(own, replayed.wireOps, undoing ? entry.inverse : entry.ops);
    // useOutline's applyFocus: the entry's focus, validated as useOutline does.
    focus = validateOutlineFocus(undoing ? entry.focusBefore : entry.focusAfter, tree);
    const rows = entryRows.get(entry);
    if (!rows) throw new Error("runner: history entry without recorded rows");
    return { command, resolved: null, base, after: tree, ops: replayed.ops, sent: replayed.wireOps, focus,
             inverse: undoing ? entry.ops : entry.inverse,
             undo: { expectedRows: undoing ? rows.before : rows.after } };
  };

  const type = (command: Command & { kind: "type" }, uid: BlockUid): Step => {
    // A draft on another block is flushed before this one starts.
    if (draft && draft.uid !== uid) flushNow();
    const base = displayed();
    const before = findNode(base, uid)?.text ?? "";
    // BlockInput opens a draft on the text its textarea shows.
    const open = draft?.uid === uid ? draft : openDraft(uid, before);
    draft = { ...open, text: command.text };
    const after = displayed();
    const ops: BlockOp[] = before !== command.text
      ? [{ op: "update_text", uid, text: command.text }] : [];
    // onFocusBlock sets the caret once, when the block takes focus, and typing
    // never moves it: an entry's focus keeps that caret. A block focused to be
    // typed into takes it at the end of the text it showed then.
    if (focusedUid() !== uid) focus = { uid, cursor: before.length };
    // Typing returns no focus; the editor's focus is left where it is.
    return { command, resolved: { kind: "type", uid, text: command.text }, base, after, ops,
             focus: null, inverse: invertOps(base, PAGE_TITLE, ops) };
  };

  for (const command of commands) {
    if (command.kind === "undo" || command.kind === "redo") {
      steps.push(replay(command));
      continue;
    }
    const shown = displayed();
    const rows = visibleUids(shown);
    if (rows.length === 0) {
      steps.push({ command, resolved: null, base: shown, after: shown, ops: [], focus: null,
                   inverse: [] });
      continue;
    }
    const r = command.row % rows.length;
    const uid = rows[r];
    if (command.kind === "type") {
      steps.push(type(command, uid));
      continue;
    }
    const text = findNode(shown, uid)?.text ?? "";
    const selection = (span: number): BlockSelection =>
      ({ anchor: uid, head: rows[Math.min(r + span, rows.length - 1)] });

    let resolved: Resolved;
    let edit: ((b: BlockNode[]) => EditResult) | null;
    switch (command.kind) {
      case "split": {
        const caret = Math.round(((command.caret % 101) / 100) * text.length);
        const fresh = mint();
        resolved = { kind: "split", uid, caret, fresh };
        edit = (b) => splitBlock(b, PAGE_TITLE, uid, caret, fresh);
        break;
      }
      case "backspace":
        resolved = { kind: command.kind, uid };
        edit = (b) => backspaceAtStart(b, PAGE_TITLE, uid);
        break;
      case "indent":
        resolved = { kind: command.kind, uid };
        edit = (b) => indentBlock(b, PAGE_TITLE, uid);
        break;
      case "outdent":
        resolved = { kind: command.kind, uid };
        edit = (b) => seam.outdentBlock(b, PAGE_TITLE, uid);
        break;
      case "moveUp":
        resolved = { kind: command.kind, uid };
        edit = (b) => moveBlockUp(b, PAGE_TITLE, uid);
        break;
      case "moveDown":
        resolved = { kind: command.kind, uid };
        edit = (b) => seam.moveBlockDown(b, PAGE_TITLE, uid);
        break;
      case "subtreeUp":
        resolved = { kind: command.kind, uid };
        edit = (b) => moveSubtreeUp(b, PAGE_TITLE, uid);
        break;
      case "subtreeDown":
        resolved = { kind: command.kind, uid };
        edit = (b) => moveSubtreeDown(b, PAGE_TITLE, uid);
        break;
      case "indentSel":
      case "outdentSel":
      case "selUp":
      case "selDown":
      case "deleteSel": {
        const sel = selection(command.span);
        const plan = {
          indentSel: indentSelection, outdentSel: outdentSelection,
          selUp: moveSelectionUp, selDown: moveSelectionDown,
          deleteSel: seam.deleteSelection,
        }[command.kind];
        resolved = { kind: command.kind, uids: selectedUids(shown, sel) };
        edit = (b) => plan(b, PAGE_TITLE, selectedUids(b, sel));
        break;
      }
      case "drop": {
        const uids = command.span > 0
          ? selectionDragUids(shown, selection(command.span), uid) ?? [uid] : [uid];
        const drag: DragSource = {
          kind: "blocks", height: 0, uid, pageTitle: PAGE_TITLE,
          ...(command.span > 0 ? { uids } : {}),
        };
        const dropAt = dropRows(shown, drag, PAGE_TITLE);
        const boundary = command.boundary % (dropAt.length + 1);
        const allowed = allowedDepths(dropAt, boundary);
        const position = { boundary, depth: allowed[command.depth % allowed.length] };
        resolved = { kind: "drop", uids, position };
        const target = resolveDrop(shown, PAGE_TITLE, drag, position);
        edit = target
          ? (b) => moveBlocksTo(b, PAGE_TITLE, uids, target.parent_uid, target.order_idx)
          : null;
        break;
      }
      case "paste": {
        const pasted = renderForest(command.forest, command.style);
        if (!isOutlinePaste(pasted)) throw new Error("runner: paste text is not an outline paste");
        const [from, to] = [command.from, command.to]
          .map((n) => n % (text.length + 1)).sort((x, y) => x - y);
        // The first root splices into the row; every other node is created,
        // depth-first, and takes the next fresh uid.
        const fresh = Array.from({ length: countNodes(command.forest) - 1 }, mint);
        let handed = 0;
        const newUid = (): BlockUid => {
          if (handed === fresh.length) {
            throw new Error("runner: paste created more blocks than its forest has");
          }
          return fresh[handed++];
        };
        resolved = { kind: "paste", uid, from, to, forest: command.forest, text: pasted, fresh };
        edit = (b) => seam.planOutlinePaste(b, PAGE_TITLE, uid, from, to, pasted, newUid);
        break;
      }
      case "collapse":
        resolved = { kind: "collapse", uid, value: command.value };
        edit = (b) => setCollapsed(b, PAGE_TITLE, uid, command.value);
        break;
      case "heading":
        resolved = { kind: "heading", uid, value: command.value };
        edit = (b) => setHeading(b, PAGE_TITLE, uid, command.value);
        break;
      case "viewType":
        resolved = { kind: "viewType", uid, value: command.value };
        edit = (b) => setViewType(b, PAGE_TITLE, uid, command.value);
        break;
    }

    const folds = FOLDS_DRAFT.has(command.kind);
    const held = heldUid();
    if (held !== null && !(folds && held === uid)) flushNow();
    if (!folds) focus = null;
    else if (focusedUid() !== uid) focus = { uid, cursor: text.length };
    if (edit === null) {
      // A drop back where it came from: the app never calls moveTo.
      steps.push({ command, resolved, base: tree, after: tree, ops: [], focus: null,
                   inverse: [] });
      continue;
    }
    const { plan: done, refusedBatch } = run(edit);
    steps.push({ command, resolved, base: done.base, after: done.next, ops: done.ops,
                 focus: done.focus, inverse: done.inverse,
                 ...(done.verdict.kind === "refused" ? { refused: done.verdict.notice } : {}),
                 ...(refusedBatch ? { refusedBatch } : {}) });
  }

  flushNow();
  return { steps, batches, end: tree, history, own, newest };
}
