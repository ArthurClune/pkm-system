// pattern: Imperative Shell
// What this tab wrote to each block it created or put back, for as long as
// the tab's undo history lives (ownText.ts has the rules).
import type { RawTitle } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { noteOwnOps, noteRetitled, type OwnBlocks } from "./ownText";

const own: OwnBlocks = new Map();
let replaying: readonly BlockOp[] | null = null;

/** For every write of this tab's, wherever in the app it was made. */
export function noteOwnWrite(ops: readonly BlockOp[]): void {
  noteOwnOps(own, ops, replaying);
}

/** Runs `send`, which sends a replay of the batch `recorded`, op for op. */
export function asReplay<T>(recorded: readonly BlockOp[], send: () => T): T {
  replaying = recorded;
  try {
    return send();
  } finally {
    replaying = null;
  }
}

/** What a notice's Undo does. */
export interface NoticeUndo {
  /** The batch that `run` sends, which can hold another device's words. Null
   * when `run` does not send in its own task, and calls asReplay itself. */
  readonly replays: readonly BlockOp[] | null;
  readonly run: () => void;
}

export function runNoticeUndo({ replays, run }: NoticeUndo): void {
  if (replays) asReplay(replays, run);
  else run();
}

/** For a page renamed from this tab, or deleted, which is `to` null. */
export function noteRetitledHere(from: RawTitle,
                                 to: RawTitle | null): void {
  noteRetitled(own, from, to);
}

/** For when the history goes, whose replays alone ask for these. */
export function forgetOwnWrites(): void {
  own.clear();
}

export const ownBlocks = (): OwnBlocks => own;
