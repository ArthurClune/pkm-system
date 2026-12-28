// pattern: Functional Core
// Which texts of a block are of this tab's making alone. A replay that
// deletes a block hashes what this tab put there, so that the server keeps a
// copy of anything else (docs/architecture/frontend-editor.md § The undo
// history). A text counts when this tab made it on one that counted: one made
// on another device's words holds them still. One that a replay made counts
// only if the text it had recorded does too: it can put back words of
// another device that this tab had taken out.
import type { BlockUid, RawTitle, Sha256Hex } from "../api/brands";
import type { BlockOp, UpdateTextOp } from "../api/ops";
import { scanGrammar } from "../grammar/scan";
import { sha256Hex } from "../replica/sha256";
import { subtreeHash } from "../replica/subtreeHash";

/** The texts that grew from one start by this tab's edits. */
interface Grown {
  readonly hashes: ReadonlySet<Sha256Hex>;
  readonly first: string;
  readonly last: string;
}

export interface OwnBlock {
  readonly parent: BlockUid | null;
  readonly gone: boolean;
  /** From the text an edit created it with; null when none did. */
  readonly made: Grown | null;
  /** From the text a replay last put it back with. That can hold another
   * device's words, which only the delete that took them out may take again. */
  readonly restored: Grown | null;
}
/** The blocks that this tab created or put back. */
export type OwnBlocks = Map<BlockUid, OwnBlock>;

/** What a block may hold for a replay to take it without a copy. */
export type OwnTextOf = (block: OwnBlock) => Grown | null;
export const forUndo: OwnTextOf = (block) => block.made;
export const forRedo: OwnTextOf = (block) => block.restored ?? block.made;

const grownFrom = (text: string): Grown =>
  ({ hashes: new Set([sha256Hex(text)]), first: text, last: text });

const withText = (grown: Grown, text: string): Grown =>
  ({ ...grown, hashes: new Set(grown.hashes).add(sha256Hex(text)) });

function grow(grown: Grown | null, op: UpdateTextOp): Grown | null {
  // With no base the server puts this text over whatever is there.
  const base = op.base_text_hash;
  if (grown === null || (base != null && !grown.hashes.has(base))) return grown;
  return withText({ ...grown, last: op.text }, op.text);
}

const UNKNOWN: OwnBlock =
  { parent: null, gone: true, made: null, restored: null };

/** What a replay's create of a block leaves it `restored` with. Of two waiting
 * ones for one block the second does nothing, so what was typed since the
 * first is still there. */
function putBack(was: OwnBlock | undefined, text: string): Grown {
  return was?.restored && !was.gone ? withText(was.restored, text)
    : grownFrom(text);
}

/** And what it leaves it `made` with: a write that found it gone is not in it
 * now. */
function madeAgain(was: OwnBlock | undefined, text: string): Grown | null {
  const made = was?.made ?? null;
  return made && was?.gone && made.hashes.has(sha256Hex(text))
    ? { ...made, last: text } : made;
}

function childrenOf(own: OwnBlocks, parent: BlockUid): BlockUid[] {
  return [...own].filter(([, b]) => b.parent === parent && !b.gone)
    .map(([uid]) => uid);
}

/** Notes in `own` what this tab sent. For a replay `recorded` is the batch as
 * its step recorded it, op for op; for an edit it is null. */
export function noteOwnOps(own: OwnBlocks, ops: readonly BlockOp[],
                           recorded: readonly BlockOp[] | null): void {
  for (const [i, op] of ops.entries()) {
    if (op.op === "create") {
      const parent = op.parent_uid ?? null;
      const was = own.get(op.uid);
      own.set(op.uid, {
        parent, gone: parent !== null && (own.get(parent)?.gone ?? false),
        ...(recorded === null ? { made: grownFrom(op.text), restored: null }
          : { made: madeAgain(was, op.text), restored: putBack(was, op.text) }),
      });
      continue;
    }
    if (op.op === "delete") {
      const gone = [op.uid];
      for (const uid of gone) {
        // Blocks this tab knows can be under one that it does not.
        gone.push(...childrenOf(own, uid));
        own.set(uid, { ...own.get(uid) ?? UNKNOWN, gone: true });
      }
      continue;
    }
    const block = "uid" in op ? own.get(op.uid) : undefined;
    if (block === undefined || !("uid" in op)) continue;
    if (op.op === "update_text") {
      const was = recorded?.[i];
      const from = was?.op === "update_text" ? sha256Hex(was.text) : null;
      const { made, restored } = block;
      const isMade = from === null || made?.hashes.has(from);
      const isBack = isMade || restored?.hashes.has(from);
      own.set(op.uid, { ...block, made: isMade ? grow(made, op) : made,
                        restored: isBack ? grow(restored, op) : restored });
    } else if (op.op === "move") {
      own.set(op.uid, { ...block, parent: op.parent_uid ?? null });
    }
  }
}

/** The hash of a subtree as this tab left it, given the text that each block
 * holds now, null where that is not known. It is of `now` exactly when all of
 * that is this tab's. */
export function ownSubtreeHash(
  own: OwnBlocks, textOf: OwnTextOf,
  now: readonly (readonly [BlockUid, string | null])[],
): Sha256Hex {
  return subtreeHash(now.flatMap(([uid, text]): [string, string][] => {
    const block = own.get(uid);
    const grown = block && textOf(block);
    if (!grown) return [];
    const isOwn = text !== null && grown.hashes.has(sha256Hex(text));
    return [[uid, isOwn ? text : grown.last]];
  }));
}

/** `root` and the blocks that this tab knows to be under it, for one that is
 * not in a tree to look at. */
export function knownSubtree(own: OwnBlocks,
                             root: BlockUid): [BlockUid, null][] {
  const uids = [root];
  for (const uid of uids) uids.push(...childrenOf(own, uid));
  return uids.map((uid) => [uid, null]);
}

/** How a link to `title` is written where the text had it in this form. */
function linkAs(kind: "page-ref" | "hashtag" | "attribute",
                title: RawTitle): string {
  const [mark, end] = kind === "hashtag" ? ["#", ""] : ["", "::"];
  const bare = mark + title + end;
  const [token] = scanGrammar(bare).tokens;
  return token?.kind === kind && token.end - token.start === bare.length
    ? bare : `${mark}[[${title}]]`;
}

/** `text` as the server leaves it when a page is renamed (pkm.rename), or
 * deleted, which is `to` null (pkm.unlink). */
export function retitled(text: string, from: RawTitle,
                         to: RawTitle | null): string {
  let [out, done] = ["", 0];
  for (const token of scanGrammar(text).tokens) {
    if (token.kind !== "page-ref" && token.kind !== "hashtag"
        && token.kind !== "attribute") continue;
    // The outer of two links wins.
    if (token.start < done || token.title !== from) continue;
    if (to === null && token.kind === "attribute") continue;
    const hash = token.kind === "page-ref" && token.tag ? "#" : "";
    out += text.slice(done, token.start)
      + (to === null ? token.title : hash + linkAs(token.kind, to));
    done = token.end;
  }
  return out + text.slice(done);
}

/** A rename or a page's delete, made in this tab, changes the texts too. */
export function noteRetitled(own: OwnBlocks, from: RawTitle,
                             to: RawTitle | null): void {
  const through = (grown: Grown | null): Grown | null => {
    if (grown === null) return null;
    const [first, last] = [grown.first, grown.last]
      .map((text) => retitled(text, from, to));
    return withText(withText({ ...grown, first, last }, first), last);
  };
  for (const [uid, block] of own) {
    own.set(uid, { ...block, made: through(block.made),
                   restored: through(block.restored) });
  }
}
