// pattern: Functional Core
// The model of one block's draft, written from contracts/frontend-editor.md
// § Drafts and commit points and § When a draft flushes: typing debounces
// into a pending draft whose base is the text the textarea showed; blur, a
// command, undo and the debounce flush it; the flush sends nothing when the
// text is its base or the tree already holds it, and otherwise sends
// update_text hashing the base. While a draft is pending the textarea keeps
// it; with none the textarea shows the tree. While a composition is in
// progress the textarea adopts nothing, and catches up when it ends.
//
// And from contracts/frontend-editor.md § Drafts and commit points, its rows
// for the draft's copy: the device holds a copy of what a flush of the pending
// draft would send, held or not, and none when it would send nothing. A write
// that does not fit leaves the copy before it, and is tried again when the
// draft or the tree next changes and at an unload. A batch has a copy of its
// own while there is room, which names the draft it takes in, and the draft's
// copy goes only then. With no room the draft's stands in for the batch's, if
// it is up to date, until a batch with a copy is typed over its text. An
// unload leaves a draft with a copy alone and asks nothing. One without is
// flushed, or with the replica behind is left and asked about; nothing is
// asked about a draft that would send nothing.
//
// And from contracts/frontend-editor.md § Keyboard policy: a keydown the IME
// owns decides nothing: one sent mid-composition, or the first keydown after
// a compositionend when it carries keyCode 229 and comes within
// IME_COMMIT_WINDOW_MS. Every other Enter splits the block, and Escape
// blurs it, flushing the draft.
//
// And from contracts/frontend-editor.md § The undo history: an undo with
// nothing written since the edit puts back the text from before it. With
// something written since, it takes back no word of that.
//
// The server here is the one block's text, applying what the editor sends in
// order. A send whose base hash is not the server's text is a conflict.
import * as fc from "fast-check";
import type { BlockOp } from "../../api/ops";
import { sha256Hex } from "../../replica/sha256";

export const DEBOUNCE_MS = 500;
export const IME_COMMIT_WINDOW_MS = 500;
/** Texts remote edits and replays land: short, so they collide with what the
 * user typed, its base and each other. */
const LANDED = ["", "a", "ab", "remote"] as const;

export type DraftCommand =
  /** `held`: as with the caret in a half-typed link, no debounce is armed. */
  | { k: "type"; ch: "a" | "b"; held: boolean }
  | { k: "erase" }
  | { k: "tick"; ms: 200 | 600 }
  /** null: what the textarea shows, as when two devices type the same. */
  | { k: "remote"; text: string | null }
  /** A queued write's text reaching the tree through an authoritative read. */
  | { k: "replay"; text: string }
  /** run() flushing the draft and splicing an attribute into the block in
   * one batch: the /goodlinks and /link-local-file shape. */
  | { k: "splice"; at: number }
  | { k: "undo" }
  | { k: "blur" }
  /** beforeunload, and the page stays; `behind`: a write made now would
   * have to wait for the replica. */
  | { k: "unload"; behind: boolean }
  /** From now on a copy cannot be written, or can again. */
  | { k: "storage"; full: boolean }
  | { k: "refocus" }
  | { k: "compose-start" }
  /** With a key: the keydown follows, at once as WebKit sends the one that
   * committed the composition, or gapMs later on the IME clock alone (no
   * timer runs) as after a composition a clicked candidate ended. */
  | { k: "compose-end"; key: KeyCommand | null; gapMs: 0 | 600 }
  | KeyCommand;

/** A keydown sent mid-composition (isComposing and keyCode 229), with
 * keyCode 229 alone (WebKit's committing keydown), or a plain one. */
export type KeyCommand = { k: "key"; key: "Enter" | "Escape"; ime: ImeFlags };

export type ImeFlags = "composing" | "229" | "plain";

function keyCommandArb(): fc.Arbitrary<KeyCommand> {
  return fc.record({
    k: fc.constant("key" as const),
    key: fc.constantFrom("Enter" as const, "Escape" as const),
    ime: fc.constantFrom<ImeFlags>("composing", "229", "229", "plain"),
  });
}

export const draftCommandArb: fc.Arbitrary<DraftCommand> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    k: fc.constant("type" as const), ch: fc.constantFrom("a" as const, "b" as const),
    held: fc.constantFrom(false, false, true),
  }) },
  { weight: 3, arbitrary: fc.constant({ k: "erase" } as const) },
  { weight: 3, arbitrary: fc.constantFrom(200, 600).map((ms) => ({ k: "tick", ms }) as const) },
  { weight: 2, arbitrary: fc.constantFrom(...LANDED).map((text) => ({ k: "remote", text }) as const) },
  { weight: 2, arbitrary: fc.constantFrom(...LANDED).map((text) => ({ k: "replay", text }) as const) },
  { weight: 2, arbitrary: fc.nat(6).map((at) => ({ k: "splice", at }) as const) },
  { weight: 2, arbitrary: fc.constant({ k: "undo" } as const) },
  { weight: 1, arbitrary: fc.constant({ k: "blur" } as const) },
  { weight: 1, arbitrary: fc.boolean().map((behind) => ({ k: "unload", behind }) as const) },
  { weight: 1, arbitrary: fc.boolean().map((full) => ({ k: "storage", full }) as const) },
  { weight: 2, arbitrary: fc.constant({ k: "refocus" } as const) },
  { weight: 3, arbitrary: fc.constant({ k: "compose-start" } as const) },
  { weight: 4, arbitrary: fc.record({
    k: fc.constant("compose-end" as const),
    key: fc.option(keyCommandArb(), { freq: 2 }),
    gapMs: fc.constantFrom<0 | 600>(0, 0, 600),
  }) },
  { weight: 3, arbitrary: keyCommandArb() },
);

/** An edit, a text from elsewhere over it, then its undo: by chance alone
 * these seldom come in a row. */
const undoOverLaterArb: fc.Arbitrary<DraftCommand[]> = fc.record({
  ch: fc.constantFrom("a" as const, "b" as const),
  text: fc.constantFrom(...LANDED),
}).map(({ ch, text }) => [{ k: "refocus" }, { k: "type", ch, held: false },
  { k: "tick", ms: 600 }, { k: "remote", text }, { k: "undo" }]);

/** An unload with a draft whose last text did not fit, though it would by
 * then when `freed`, or the one before did not. */
const unloadWhenFullArb: fc.Arbitrary<DraftCommand[]> = fc.record({
  ch: fc.constantFrom("a" as const, "b" as const), held: fc.boolean(),
  full: fc.boolean(), behind: fc.boolean(), freed: fc.boolean(),
}).map(({ ch, held, full, behind, freed }) => [{ k: "refocus" },
  { k: "storage", full: !full }, { k: "type", ch, held },
  { k: "storage", full }, { k: "type", ch, held },
  { k: "storage", full: full && !freed }, { k: "unload", behind }]);

/** A draft with a copy flushed when its batch has no room for one, then
 * perhaps an edit typed over it that has. */
const flushWhenFullArb: fc.Arbitrary<DraftCommand[]> = fc.record({
  ch: fc.constantFrom("a" as const, "b" as const), held: fc.boolean(),
  full: fc.boolean(),
}).map(({ ch, held, full }) => [{ k: "refocus" },
  { k: "storage", full: false }, { k: "type", ch, held },
  { k: "storage", full: true }, { k: "blur" }, { k: "storage", full },
  { k: "refocus" }, { k: "type", ch, held }, { k: "blur" }]);

/** Another device types the draft's text too, and then something else. */
const sameTextArb: fc.Arbitrary<DraftCommand[]> = fc.record({
  ch: fc.constantFrom("a" as const, "b" as const),
  text: fc.constantFrom(...LANDED),
}).map(({ ch, text }) => [{ k: "refocus" }, { k: "storage", full: false },
  { k: "type", ch, held: true }, { k: "remote", text: null },
  { k: "remote", text }]);

export const draftExampleArb = fc.record({
  start: fc.constantFrom<string>("", "ab"),
  commands: fc.array(fc.oneof(
    { weight: 30, arbitrary: draftCommandArb.map((command) => [command]) },
    { weight: 1, arbitrary: undoOverLaterArb },
    { weight: 1, arbitrary: unloadWhenFullArb },
    { weight: 1, arbitrary: flushWhenFullArb },
    { weight: 1, arbitrary: sameTextArb },
  ), { minLength: 1, maxLength: 24 }).map((moves) => moves.flat()),
});
export type DraftExample = { start: string; commands: DraftCommand[] };

export interface Pending { text: string; base: string }

/** The block's text before a batch and after it, and between its two edits
 * when it sent a draft first: a word of the draft is the batch's own too. */
export interface Made { before: string; between: string; after: string }

export interface DraftModel {
  /** What the server holds for the block. */
  server: string;
  pending: Pending | null;
  /** What the device holds of the pending draft. */
  copy: Pending | null;
  /** No copy can be written. */
  full: boolean;
  /** The texts of the drafts whose copies stand in for a batch's own, oldest
   * first. */
  standIns: string[];
  /** A remote edit or replay landed while the pending draft was. */
  landedUnderDraft: boolean;
  /** The undoable batches, newest last. */
  undo: Made[];
  now: number;
  due: number | null;
  /** What the textarea shows; it moves only by an edit while composing. */
  display: string;
  composing: boolean;
  /** When the last composition ended, until the next keydown. */
  endedAt: number | null;
}

export function initialModel(start: string): DraftModel {
  return { server: start, pending: null, copy: null, full: false, standIns: [],
           landedUnderDraft: false, undo: [],
           now: 0, due: null, display: start, composing: false,
           endedAt: null };
}

/** What the textarea must show after a step: while composing it adopts
 * nothing. */
export function displayed(m: DraftModel): string {
  return m.composing ? m.display : shown(m);
}

/** Whether the IME owns a keydown with these flags. */
export function imeOwns(m: DraftModel, ime: ImeFlags): boolean {
  if (m.composing || ime === "composing") return true;
  return ime === "229" && m.endedAt !== null
    && m.now - m.endedAt < IME_COMMIT_WINDOW_MS;
}

/** What the textarea must show: the pending draft, else the tree. */
export function shown(m: DraftModel): string {
  return m.pending?.text ?? m.server;
}

/** The send a flush makes, or null when it sends nothing. */
export function flushSend(m: DraftModel): Pending | null {
  const p = m.pending;
  if (p === null || p.text === p.base || p.text === m.server) return null;
  return p;
}

/** The model once the device's copy was brought up to date, if it could be. */
export function afterCopying(m: DraftModel): DraftModel {
  const send = flushSend(m);
  return send !== null && m.full ? m : { ...m, copy: send };
}

/** Whether the device holds what a flush would send. */
export function copied(m: DraftModel): boolean {
  const send = flushSend(m);
  return m.copy?.text === send?.text && m.copy?.base === send?.base;
}

/** The model after a flush, before its send reaches the server. */
export function afterFlush(m: DraftModel): DraftModel {
  return { ...m, pending: null, copy: null, landedUnderDraft: false,
           due: null };
}

/** The drafts' copies left standing in once `ops` are handed over, `m` being
 * the model before that. `flushes`: they begin with the pending draft. No
 * batch is stored here, so none goes for that. */
export function standInsAfter(m: DraftModel, ops: readonly BlockOp[],
                              flushes: boolean): string[] {
  const send = flushes ? flushSend(m) : null;
  if (m.full) {
    return send !== null && copied(m) ? [...m.standIns, send.text] : m.standIns;
  }
  return m.standIns.filter((text) => !ops.some((op) =>
    op.op === "update_text" && op.base_text_hash === sha256Hex(text)));
}

/** The model after the user's edit made the textarea show `text`. A clean
 * draft's base is what the textarea showed, which is not the server's text
 * when it landed during a composition: that counts as landing under the
 * draft. */
export function afterEdit(m: DraftModel, text: string,
                          held = false): DraftModel {
  const pending = m.pending === null ? { text, base: m.display }
                                     : { ...m.pending, text };
  const stale = m.pending === null && m.display !== m.server;
  return afterCopying({
    ...m, pending, due: held ? null : m.now + DEBOUNCE_MS, display: text,
    landedUnderDraft: m.landedUnderDraft || stale });
}

/** Text that the tree has already changes nothing there. Whether a copy that
 * did not fit is then tried again is not said, so `retried` is what was seen
 * to happen. */
export function afterLanded(m: DraftModel, text: string,
                            retried: boolean): DraftModel {
  const landed = { ...m, server: text,
                   landedUnderDraft: m.landedUnderDraft || m.pending !== null };
  return text === m.server && !retried ? landed : afterCopying(landed);
}

/** What is wrong with `result` as the undo of `made` in a block that read
 * `live`, or null. Which of the edit's words are taken back from a text that
 * something else changed is undoRun.ts's to say. */
export function undoProblem(made: Made, live: string,
                            result: string): string | null {
  const said = (what: string) =>
    `undo: of ${JSON.stringify(made)} in ${JSON.stringify(live)}: ${what}, the `
      + `server holds ${JSON.stringify(result)}`;
  if (live === made.after) {
    return result === made.before ? null : said("expected the text before it");
  }
  const [before, own, now, then] = [
    made.before, `${made.between} ${made.after}`, live, result,
  ].map((text) => new Set(text.split(/\s+/).filter(Boolean)));
  if ([...now].some((word) => !own.has(word) && !then.has(word))) {
    return said("a word written since is gone");
  }
  if ([...then].some((word) => !now.has(word)
      && (!before.has(word) || own.has(word)))) {
    return said("a word is back that the edit did not take out");
  }
  return null;
}

type TextOp = Extract<BlockOp, { op: "update_text" }>;

/** Apply one sent op to the model's server. A text op whose base hash is not
 * the server's text is a conflict; it is a problem unless `conflictAllowed`
 * (a remote edit or replay landed under the draft being flushed). */
export function serverApply(m: DraftModel, op: BlockOp,
                            conflictAllowed: boolean): {
  model: DraftModel; problem: string | null; conflict: boolean;
} {
  if (op.op !== "update_text") {
    return { model: m, problem: `unexpected ${op.op} op`, conflict: false };
  }
  const t: TextOp = op;
  const conflict = t.base_text_hash !== undefined
    && t.base_text_hash !== sha256Hex(m.server);
  const problem = conflict && !conflictAllowed
    ? `conflict: update_text ${JSON.stringify(t.text)} hashes a base other `
      + `than the server's ${JSON.stringify(m.server)}, with no remote edit `
      + "or replay under the draft"
    : null;
  return { model: { ...m, server: t.text }, problem, conflict };
}

/** The update_text a flush of `p` must send. */
export function flushOpMatches(op: BlockOp | undefined, p: Pending): string | null {
  if (op?.op === "update_text" && op.text === p.text
      && op.base_text_hash === sha256Hex(p.base)) return null;
  return `draft flush: expected update_text ${JSON.stringify(p.text)} hashing `
    + `the base ${JSON.stringify(p.base)} it was typed over, got `
    + `${JSON.stringify(op ?? null)}`;
}
