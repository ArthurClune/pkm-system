// pattern: Functional Core
// The suite's properties, stated over what the runner recorded. Each problem
// names its property first (valid, meaning, silent, undoable, focus,
// refusal, copy, undo-stack, undo-all, redo-all) so a failing run says which
// one broke.
import type { BlockUid } from "../../api/brands";
import type { BlockOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { textLimitViolation } from "../../grammar/textLimits";
import { linkedTitleRefusal } from "../../replica/titles";
import { takeRedo, takeUndo, type HistoryState } from "../../outline/history";
import { nodeSubtreePairs } from "../../outline/baseTextHash";
import { applyOpInPlace, applyOpsWithChange, blocksEqual, cloneTree,
         findNode } from "../../outline/tree";
import { BlockAuthors } from "../../test-authors";
import { clientIdOf } from "../../test-mint";
import { PAGE_TITLE } from "./arbitraries";
import { expectedRows } from "./model";
import { readingRows, rowsDiff, structural, treeProblems, type Row } from "./reading";
import { replayEntry, type Run, type Step } from "./run";

/** null when the structural lines match, else the first that differs. */
function structuralDiff(expected: readonly Row[], actual: readonly Row[]): string | null {
  const [want, got] = [structural(expected), structural(actual)];
  const n = Math.max(want.length, got.length);
  for (let i = 0; i < n; i++) {
    if (want[i] !== got[i]) {
      return `row ${i} differs: expected ${want[i] ?? "(none)"}, actual ${got[i] ?? "(none)"}`;
    }
  }
  return null;
}

const valid = (blocks: readonly BlockNode[]): string[] =>
  treeProblems(blocks).map((p) => `valid: ${p}`);

/** Ops that change the tree they ran on exactly when the tree after differs
 * from it. */
function changedProblems(step: Step): string[] {
  const changed = applyOpsWithChange(step.base, step.ops, PAGE_TITLE).changed;
  if (changed !== blocksEqual(step.base, step.after)) return [];
  return [changed
    ? "silent: its ops change the tree they ran on, but the tree after equals it"
    : "silent: its ops change nothing on the tree they ran on, but the tree after differs"];
}

/** A text the server refuses to store: past a text limit, or holding a
 * ref to a title it refuses. */
const refusable = (text: string): boolean =>
  textLimitViolation(text) !== null || linkedTitleRefusal(text) !== null;

/** A returned focus names a row that is shown, with its caret inside the
 * text. */
function focusProblems(step: Step, afterRows: readonly Row[]): string[] {
  if (!step.focus) return [];
  const { uid, cursor } = step.focus;
  const row = afterRows.find((r) => r.uid === uid);
  if (!row) return [`focus: ${uid} is not in the tree`];
  if (row.hidden) return [`focus: ${uid} is hidden under a collapsed ancestor`];
  if (cursor < 0 || cursor > row.text.length) {
    return [`focus: caret ${cursor} on ${uid} is outside [0, ${row.text.length}]`];
  }
  return [];
}

const TAB = clientIdOf("outline-tab");

/** The server takes a batch, on the page as it has it: nobody else writes
 * here, so it must have nothing to keep a copy of. */
function copyProblems(base: BlockNode[], sent: readonly BlockOp[],
                      authors: BlockAuthors): string[] {
  const page = cloneTree(base);
  return sent.flatMap((op) => {
    const holds = (): [BlockUid, string][] => {
      const node = "uid" in op ? findNode(page, op.uid) : null;
      return node ? nodeSubtreePairs(node) : [];
    };
    const before = holds();
    applyOpInPlace(page, op, PAGE_TITLE);
    return "uid" in op && authors.take(op, TAB, before, holds())
      ? [`copy: the server would keep a copy of ${op.uid}`] : [];
  });
}

/** Properties 1–5 for a command step. An undo or redo step has no model of
 * its own: the undo-stack model stands in for meaning, and it has no noop. */
export function stepProblems(step: Step): string[] {
  const problems = valid(step.after);
  const afterRows = readingRows(step.after);

  if (step.command.kind === "undo" || step.command.kind === "redo") {
    if (!step.undo) throw new Error("checks: undo/redo step without expected rows");
    const diff = structuralDiff(step.undo.expectedRows, afterRows);
    if (diff) problems.push(`undo-stack: ${step.command.kind} ${diff}`);
    return [...problems, ...changedProblems(step), ...focusProblems(step, afterRows)];
  }

  // A command with no visible row to act on is a noop.
  const baseRows = readingRows(step.base);
  const modelled = step.resolved ? expectedRows(baseRows, step.resolved) : { kind: "noop" as const };
  // A refused command is a noop, but only when what the model expects it to
  // store holds a text the server refuses that the command writes: a judge
  // that refused more would otherwise turn every check of the command into
  // a noop's.
  const unchanged = new Set(baseRows.map((r) => `${r.uid}\n${r.text}`));
  if (step.refused !== undefined
      && !(modelled.kind === "rows"
        && modelled.rows.some((r) => refusable(r.text) && !unchanged.has(`${r.uid}\n${r.text}`)))) {
    problems.push(`refusal: refused (${step.refused}), but the model expects nothing the` +
                  " server refuses");
  }
  const expected = step.refused === undefined ? modelled : { kind: "noop" as const };
  const diff = rowsDiff(expected.kind === "noop" ? baseRows : expected.rows, afterRows);
  if (diff) problems.push(`meaning: ${diff}`);

  if ((expected.kind === "noop") !== (step.ops.length === 0)) {
    problems.push(expected.kind === "noop"
      ? `silent: the model calls this a no-op but it emitted ${JSON.stringify(step.ops)}`
      : "silent: the model expects a change but it emitted no ops");
  }
  problems.push(...changedProblems(step));

  if (step.inverse === null && step.ops.some((op) => op.op !== "set_collapsed")) {
    problems.push(`undoable: no inverse for ${JSON.stringify(step.ops)}`);
  }
  return [...problems, ...focusProblems(step, afterRows)];
}

/** Replays every entry on one side of the stack, newest first. */
function replayAll(tree: BlockNode[], history: HistoryState, authors: BlockAuthors,
                   direction: "undo" | "redo",
                   problems: string[], property: string):
    { tree: BlockNode[]; history: HistoryState } {
  for (let k = 0; ; k++) {
    const { state, entry } = direction === "undo" ? takeUndo(history) : takeRedo(history);
    if (!entry) return { tree, history };
    history = state;
    const { blocks, wireOps } = replayEntry(tree, entry, direction);
    problems.push(...copyProblems(tree, wireOps, authors));
    tree = blocks;
    for (const p of treeProblems(tree)) problems.push(`${property}: ${direction} ${k}: ${p}`);
  }
}

/** Every step's problems, then properties 6–7 over the whole history. */
export function sequenceProblems(start: BlockNode[], run: Run): string[] {
  const problems = run.steps.flatMap((step, i) =>
    stepProblems(step).map((p) => `${p} [step ${i} ${step.command.kind}]`));

  const authors = new BlockAuthors();
  for (const { pre, ops } of run.batches) {
    problems.push(...copyProblems(pre, ops, authors));
  }
  const undone = replayAll(run.end, run.history, authors, "undo", problems, "undo-all");
  const missed = structuralDiff(readingRows(start), readingRows(undone.tree));
  if (missed) problems.push(`undo-all: the start ${missed}`);

  const redone = replayAll(undone.tree, undone.history, authors, "redo", problems, "redo-all");
  // The rows recorded with the newest entry, not run.end: a sequence that
  // ended in undo still holds entries on its redo stack, and one that ended in
  // redo reached run.end through the replay under test.
  const short = structuralDiff(run.newest, readingRows(redone.tree));
  if (short) problems.push(`redo-all: the newest entry ${short}`);
  return problems;
}
