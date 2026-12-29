// pattern: Functional Core
// The editor's pending draft: the text typed into one block, the text it was
// typed over, and the text op it flushes.
import type { BatchId, BlockUid, CanonicalTitle } from "../api/brands";
import type { BlockNode } from "../api/payloads";
import type { UpdateTextOp } from "../api/ops";
import { sha256Hex } from "../replica/sha256";
import { findNode } from "./tree";

/** An editor draft: the text typed into one block, and the text its
 * textarea showed when typing started, which the user typed over. That can
 * differ from the tree's text: a remote batch reaches the tree before the
 * textarea adopts it, and a dirty textarea never adopts it at all. */
export interface PendingDraft {
  /** Names its copy on the device (SyncActions.keepDraft). */
  id: BatchId;
  uid: BlockUid;
  text: string;
  base: string;
}

/** A draft opened on the text its textarea showed: `base` and `text` both. */
export function openDraft(
  id: BatchId, uid: BlockUid, shown: string,
): PendingDraft {
  return { id, uid, text: shown, base: shown };
}

/** The edit a draft makes. It carries the hash of the text the draft was
 * typed over (its base), not of whatever the tree holds now, so a remote edit
 * that landed under the draft forks a conflict copy instead of being
 * overwritten. */
export function draftOp(
  { uid, text, base }: PendingDraft, pageTitle: CanonicalTitle,
): UpdateTextOp {
  return {
    op: "update_text", uid, text, base_text_hash: sha256Hex(base),
    page_title: pageTitle,
  };
}

/** Whether a flush of the draft would send its text: not when nothing changed
 * (the text equals the base) or the tree already holds the text. */
export function draftSends(
  { uid, text, base }: PendingDraft, blocks: BlockNode[],
): boolean {
  return text !== base && findNode(blocks, uid)?.text !== text;
}

/** The text op a draft flushes. It ships even when the block has left this
 * tree (a remote delete or cross-page move): the server applies it wherever
 * the block now lives, and lands an edit to a deleted block on today's daily
 * note. Empty only when draftSends says so. */
export function pendingTextOps(
  pending: PendingDraft | null,
  blocks: BlockNode[],
  pageTitle: CanonicalTitle,
): UpdateTextOp[] {
  return pending && draftSends(pending, blocks)
    ? [draftOp(pending, pageTitle)] : [];
}
