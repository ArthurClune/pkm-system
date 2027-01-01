// pattern: Functional Core
// What this tab holds of a page, under the title the page has gone to.
import type { CanonicalTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { PageMove } from "../sync/pageMoves";
import type { OutlineReplayAction } from "./outlineState";

/** The moves of one step are made together: two pages can swap titles. */
export type Moves = readonly PageMove[];

export function retitle<T extends string>(
  name: T, moves: Moves,
): T | CanonicalTitle {
  const had: string = name;
  return moves.find(({ from }) => from === had)?.to ?? name;
}

/** A ticket's scope: what it is of, then the titles. */
export const retitleScope = ([of, ...names]: readonly string[],
                             moves: Moves): readonly string[] =>
  of === "page" ? [of, ...names.map((name) => retitle(name, moves))]
    : [of, ...names];

export const retitleOps = (ops: readonly BlockOp[], moves: Moves): BlockOp[] =>
  ops.map((op) => "page_title" in op && op.page_title
    ? { ...op, page_title: retitle(op.page_title, moves) } : op);

export const retitleReplay = (
  replay: readonly OutlineReplayAction[], moves: Moves,
): OutlineReplayAction[] =>
  replay.map((action) => action.type === "ops"
    ? { ...action, ops: retitleOps(action.ops, moves) } : action);
