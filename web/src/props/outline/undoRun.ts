// pattern: Imperative Shell
// The undo property for a page that an outline shows, or none does, or one did
// a moment ago: edits made in it are undone and redone while this tab's own
// writes to it are waiting, taken by the server but not said to be, delivered
// or refused, through the real undo manager, the session it finds and the read
// it makes. undoModel.ts says what a replay may make of a page. This file keeps
// what the server has, what each read of it holds, and so what every replay
// must be made over; undoOutline.ts keeps what the session holds. Another
// device can rename the page, which every read and replay goes by from then on.
import * as fc from "fast-check";
import { vi } from "vitest";
import type { BlockUid } from "../../api/brands";
import { REFRESH_WAIT_MS } from "../../api/client";
import type { BlockOp } from "../../api/ops";
import { setOfflineGateway } from "../../api/offlineGateway";
import { planCommand } from "../../outline/command";
import { followRename } from "../../outline/followPages";
import { resetKnownPages } from "../../outline/knownPages";
import * as notices from "../../outline/notices";
import { trackActiveOutlineWrite } from "../../outline/outlineSessions";
import { queueAndShow } from "../../outline/queueAndShow";
import { applyOps } from "../../outline/tree";
import { historyIdle, performRedo, performUndo, recordHistory,
         registerOutlineHistory, resetHistory } from "../../outline/undoManager";
import { sha256Hex } from "../../replica/sha256";
import type { DeliveryOutcome, WriteTicket } from "../../sync/opQueue";
import { BlockAuthors } from "../../test-authors";
import { defer, jsonResponse, makeSync, pagePayload } from "../../test-helpers";
import { canonicalTitleOf, clientIdOf, orderIdxOf,
         ticketIdOf } from "../../test-mint";
import { asReplayed, copyOf, copyOfText, editWords, here, isOn, keyFor,
         orderOf, orderWith, putsBack, repeatsIn, subtreeOf, takesOut, textOf,
         verdictOn, withAway, withBlock, withPlace, withText, withoutSubtree,
         wordsOf, wrongText, type AnyEdit, type How, type Kind,
         type Page, type Part, type Row } from "./undoModel";
import { blocksOf, uid, UndoOutline } from "./undoOutline";

/** `block` counts through those that are there. */
interface Aim { readonly block: number; readonly how: How; readonly at: number }

export type Step =
  /** An edit in the page's outline, made before the page was left if none
   * shows it now. */
  | ({ readonly t: "edit"; readonly stored: boolean;
       /** Another word that the same step changes. */
       readonly with: Aim | null } & Aim)
  /** A block moved in the page's outline. */
  | { readonly t: "move"; readonly block: number; readonly at: number;
      readonly stored: boolean }
  /** A block made under another in the page's outline, or one of those
   * deleted there with all that is under it. */
  | { readonly t: "make" | "remove"; readonly block: number;
      readonly stored: boolean }
  /** A block made under another by this tab from elsewhere, or by another
   * device. */
  | { readonly t: "cell"; readonly block: number; readonly stored: boolean }
  | { readonly t: "theirs"; readonly block: number }
  /** A write of this tab's from elsewhere, which history does not have. */
  | ({ readonly t: "write"; readonly stored: boolean } & Aim)
  /** Another device's write. */
  | ({ readonly t: "other" } & Aim)
  /** The Undo of the last write's notice. */
  | { readonly t: "unwrite"; readonly stored: boolean }
  /** Another device moves a block that a step made to another page. */
  | { readonly t: "away"; readonly block: number }
  /** Another device deletes one, with all that is under it. */
  | { readonly t: "gone"; readonly block: number }
  /** Another device renames the page, and this tab is told. */
  | { readonly t: "rename" }
  /** The page's outline is opened, or left. */
  | { readonly t: "open" | "close" }
  /** What other devices did reaches this tab, if it has not. */
  | { readonly t: "hear" }
  | { readonly t: Kind }
  /** The server takes the first waiting write, and has not said so yet. */
  | { readonly t: "take" }
  /** The first write is delivered, or refused if the server did not take it. */
  | { readonly t: "deliver" }
  | { readonly t: "refuse" }
  /** The time that a replay waits for a write runs out. */
  | { readonly t: "limit" }
  /** The page read that is out is answered, with the page as it was when it
   * was asked for or as it is now. */
  | { readonly t: "answer"; readonly late: boolean };

export interface Example {
  readonly replica: boolean;
  /** An outline shows the page from the start. */
  readonly open?: boolean;
  /** Another device's batch comes only when a step says so. */
  readonly lags?: boolean;
  readonly steps: readonly Step[];
}

/** The page goes round these, so that it also comes back to one it had. */
const TITLES = ["Undo Property", "Undo Renamed", "Undo Renamed Again"]
  .map(canonicalTitleOf);
const ELSEWHERE = canonicalTitleOf("Undo Elsewhere");
const [TAB, OTHER] = ["tab", "other"].map(clientIdOf);
/** The error of a refused write that makes, moves or deletes a block. */
export const REFUSED_PLACES = "no such place";
const BLOCKS = 3;
const WORDS = 3;

const block3 = fc.nat({ max: BLOCKS - 1 });
/** More than there are at the start, and counted from the newest, so that the
 * blocks that steps make are often the ones changed. */
const anyBlock = fc.nat({ max: BLOCKS + 2 });
const aim = {
  block: anyBlock, at: fc.nat({ max: 5 }),
  how: fc.constantFrom<How>("swap", "swap", "swap", "add", "add", "cut", "cut",
                            "repeat"),
};
const stored = fc.boolean();
const only = <T extends Step["t"]>(t: T) => fc.constant({ t } as const);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    t: fc.constant("edit" as const), ...aim, stored,
    with: fc.option(fc.record(aim), { freq: 2 }) }) },
  { weight: 4, arbitrary: fc.record({
    t: fc.constant("move" as const), block: block3, at: fc.nat({ max: 5 }),
    stored }) },
  { weight: 3, arbitrary: fc.record({
    t: fc.constantFrom("make" as const, "make" as const, "remove" as const),
    block: anyBlock, stored }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("cell" as const), block: anyBlock, stored }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("theirs" as const), block: anyBlock }) },
  { weight: 3, arbitrary: fc.record({
    t: fc.constant("write" as const), ...aim, stored }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("other" as const), ...aim }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constant("unwrite" as const), stored }) },
  { weight: 1, arbitrary: fc.record({
    t: fc.constantFrom("away" as const, "gone" as const), block: anyBlock }) },
  { weight: 7, arbitrary: only("undo") },
  { weight: 3, arbitrary: only("redo") },
  { weight: 3, arbitrary: only("take") },
  { weight: 5, arbitrary: only("deliver") },
  { weight: 1, arbitrary: only("refuse") },
  { weight: 1, arbitrary: only("limit") },
  { weight: 1, arbitrary: only("rename") },
  { weight: 1, arbitrary: only("open") },
  { weight: 1, arbitrary: only("close") },
  { weight: 1, arbitrary: only("hear") },
  { weight: 6, arbitrary: fc.record({
    t: fc.constant("answer" as const), late: fc.boolean() }) },
);
/** A step made on the newest block, by this tab or another device. */
const onNewest: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ t: fc.constantFrom("other" as const, "write" as const),
              ...aim, block: fc.constant(0), stored }),
  fc.record({ t: fc.constantFrom("theirs" as const, "cell" as const),
              block: fc.constant(0), stored }));
const DELIVERED: Step[] = [{ t: "deliver" }, { t: "deliver" }];
/** What ends the time that a replay waits for, and every read there is. */
const READ: Step[] = [{ t: "limit" }, { t: "answer", late: true }];
/** A replay with what lets it be sent. */
const replayed = (t: Kind): Step[] => [{ t }, ...DELIVERED, ...READ];
/** A block made and perhaps deleted, and that taken back and perhaps made
 * again, with writes to it between: by chance too rare to count on. */
const scene: fc.Arbitrary<Step[]> = fc.record({
  stored, known: fc.boolean(), before: fc.array(onNewest, { maxLength: 2 }),
  removed: fc.boolean(), after: fc.array(onNewest, { maxLength: 1 }),
  last: fc.constantFrom<Kind>("undo", "undo", "redo"),
}).map(({ stored: isStored, known, before, removed, after, last }) => [
  { t: "make", block: 0, stored: isStored },
  // Else another device's write is to another block.
  ...(known ? DELIVERED : []), ...before,
  ...(removed ? [{ t: "remove", block: 0, stored: isStored } as const,
                 ...replayed("undo")] : []),
  ...after, ...replayed(removed ? last : "undo")]);
/** A word that another device put in a new block, cut by an edit here that is
 * then undone, and the block after it. */
const cutScene: fc.Arbitrary<Step[]> = fc.record({
  stored, at: fc.nat({ max: 2 }) }).map(({ stored: isStored, at }) => [
  { t: "make", block: 0, stored: isStored }, ...DELIVERED,
  { t: "other", block: 0, at, how: "add" },
  { t: "edit", block: 0, at, how: "cut", stored: isStored, with: null },
  ...replayed("undo"), ...replayed("undo")]);
/** A word that another device put in a new block, cut by a write that history
 * does not have and put back by its notice's Undo. */
const unwriteScene: fc.Arbitrary<Step[]> = fc.record({
  stored, at: fc.nat({ max: 2 }), back: fc.nat({ max: 3 }),
}).map(({ stored: isStored, at, back }) => [
  { t: "make", block: 0, stored: isStored }, ...DELIVERED,
  { t: "other", block: 0, at, how: "add" },
  { t: "write", block: 0, at, how: "cut", stored: isStored },
  ...(back > 0 ? [{ t: "unwrite", stored: isStored } as const] : []),
  ...DELIVERED, ...replayed("undo")]);
/** A word that another device put in a new block, cut here and put back once
 * the block was deleted and that undone. The redo of the delete then takes it:
 * pressed before the word is back or after, perhaps with another device's
 * write in the block between. */
const putBackScene: fc.Arbitrary<Step[]> = fc.record({
  stored, at: fc.nat({ max: 2 }), how: fc.constantFrom<How>("swap", "cut"),
  by: fc.constantFrom("notice", "early", "undo"),
  others: fc.array(fc.record({ t: fc.constant("other" as const), ...aim,
                               block: fc.constant(0) }), { maxLength: 1 }),
}).map(({ stored: isStored, at, how, by, others }): Step[] => {
  const change = { block: 0, at, how, stored: isStored };
  const unwrite: Step = { t: "unwrite", stored: isStored };
  const last: Step[] = by === "early"
    ? [{ t: "redo" }, unwrite, ...DELIVERED, { t: "limit" },
       { t: "answer", late: true }]
    : by === "notice" ? [unwrite, ...DELIVERED, ...others, ...replayed("redo")]
      : [...replayed("undo"), ...DELIVERED, ...others, { t: "redo" },
         { t: "limit" }, { t: "answer", late: true }, { t: "refuse" },
         ...replayed("redo")];
  return [
    { t: "make", block: 0, stored: isStored }, ...DELIVERED,
    { t: "other", block: 0, at, how: "add" },
    by === "undo" ? { t: "edit", ...change, with: null }
      : { t: "write", ...change },
    { t: "remove", block: 0, stored: isStored }, ...replayed("undo"),
    ...DELIVERED, ...last, ...DELIVERED];
});
/** A new block, perhaps with another under it, that another device moves to
 * another page and perhaps writes in. */
const awayScene: fc.Arbitrary<Step[]> = fc.record({
  edit: fc.option(fc.record({
    t: fc.constant("edit" as const), ...aim, block: fc.constant(0), stored,
    with: fc.constant(null) }), { freq: 4 }),
  under: fc.boolean(), others: fc.array(fc.record({
    t: fc.constant("other" as const), ...aim,
    block: fc.nat({ max: 1 }) }), { maxLength: 1 }),
  again: fc.constantFrom<Kind>("undo", "undo", "redo"),
}).map(({ edit, under, others, again }) => [
  { t: "make", block: 0, stored: true }, ...DELIVERED,
  ...(under ? [{ t: "cell", block: 0, stored: true } as const] : []),
  ...(edit ? [edit] : []), ...DELIVERED,
  { t: "away", block: under ? 1 : 0 }, ...others,
  ...replayed("undo"), ...replayed(again)]);
/** A step that changes two blocks, of which another device deletes one and
 * writes in the other. */
const goneScene: fc.Arbitrary<Step[]> = fc.record({
  edit: fc.record({ t: fc.constant("edit" as const), ...aim,
                    block: fc.constant(0), stored,
                    with: fc.record({ ...aim, block: fc.constant(1) }) }),
  other: fc.record({ t: fc.constant("other" as const), ...aim,
                     block: fc.constant(1) }),
  more: fc.boolean() }).map(({ edit, other, more }) => [
  { t: "make", block: 0, stored: true }, ...DELIVERED, edit, ...DELIVERED,
  other, { t: "gone", block: 0 }, ...replayed("undo"), ...replayed("redo"),
  ...(more ? replayed("undo") : [])]);
/** A block of another device's, deleted and put back here, that goes with the
 * new one it is under. Before the server gets that, the other device moves it
 * away with a block that it put under it. */
const movedScene: fc.Arbitrary<Step[]> = fc.record({
  stored, others: fc.array(onNewest, { maxLength: 1 }),
}).map(({ stored: isStored, others }) => [
  { t: "make", block: 0, stored: isStored }, ...DELIVERED,
  { t: "theirs", block: 0 }, { t: "remove", block: 0, stored: isStored },
  ...replayed("undo"), ...DELIVERED, { t: "theirs", block: 0 },
  // Not delivered yet, whether it is sent at the press or once it has read.
  { t: "undo" }, ...READ, { t: "away", block: 1 }, ...others, ...DELIVERED,
  ...replayed("redo"), ...DELIVERED, ...replayed("redo"), ...DELIVERED]);
/** An undo and its redo that the server both refuses. */
const refusedScene: fc.Arbitrary<Step[]> = fc.record({
  edit: fc.record({ t: fc.constant("edit" as const), ...aim, stored,
                    with: fc.constant(null) }),
  last: fc.constantFrom<Kind>("undo", "undo", "redo"),
}).map(({ edit, last }) => [
  edit, ...DELIVERED, { t: "undo" }, ...READ, { t: "redo" }, ...READ,
  // A page that is open is read again before the second one goes.
  { t: "refuse" }, ...READ, { t: "refuse" }, ...READ, ...replayed(last)]);
/** An edit undone beside another device's change, and redone and perhaps
 * undone once more, straight away or beside one more change. */
const backScene: fc.Arbitrary<Step[]> = fc.record({
  edit: fc.record({ t: fc.constant("edit" as const), ...aim,
                    block: fc.constant(0), stored, with: fc.constant(null) }),
  others: fc.array(fc.record({ t: fc.constant("other" as const), ...aim,
                               block: fc.constant(0) }),
                   { minLength: 1, maxLength: 2 }),
  more: fc.boolean() }).map(({ edit, others: [other, late], more }) => [
  edit, ...DELIVERED, other, ...replayed("undo"),
  ...(late ? [late] : []), ...replayed("redo"),
  ...(more ? replayed("undo") : [])]);
export const exampleArb: fc.Arbitrary<Example> = fc.record({
  replica: fc.boolean(), open: fc.boolean(), lags: fc.boolean(),
  steps: fc.array(fc.oneof(
    { weight: 72, arbitrary: stepArb.map((step) => [step]) },
    { weight: 3, arbitrary: scene },
    { weight: 1, arbitrary: cutScene },
    { weight: 3, arbitrary: backScene },
    { weight: 1, arbitrary: unwriteScene },
    { weight: 1, arbitrary: putBackScene },
    { weight: 1, arbitrary: awayScene },
    { weight: 1, arbitrary: goneScene },
    { weight: 1, arbitrary: movedScene },
    { weight: 1, arbitrary: refusedScene }), { maxLength: 24, size: "max" })
    .map((steps) => steps.flat()),
});

const pairsOf = (rows: Page) =>
  rows.map((row): [BlockUid, string] => [uid(row.id), row.text]);

const idOf = (op: BlockOp): number =>
  ("uid" in op ? Number(op.uid.slice("tuid-".length)) : NaN);
const placesIn = (ops: readonly BlockOp[]): boolean =>
  ops.some((op) => op.op !== "update_text");

/** The page once the op is made in it; one of a block that is gone does
 * nothing. */
function putOp(page: Page, op: BlockOp): Page {
  const id = idOf(op);
  if (op.op === "create") {
    const under = op.parent_uid == null ? undefined
      : Number(op.parent_uid.slice("tuid-".length));
    return withBlock(page, { id, under, key: op.order_idx, text: op.text });
  }
  if (!isOn(page, id)) return page;
  if (op.op === "move" && op.page_title === ELSEWHERE) {
    return withoutSubtree(page, id);
  }
  if (op.op === "move") return withPlace(page, id, op.order_idx);
  if (op.op === "delete") return withoutSubtree(page, id);
  return op.op === "update_text" ? withText(page, id, op.text) : page;
}
const putAll = (page: Page, ops: readonly BlockOp[]): Page =>
  ops.reduce(putOp, page);

interface Write {
  readonly ops: readonly BlockOp[];
  /** Whether it makes, moves or deletes a block. */
  readonly places: boolean;
  /** Looks at what the server had when it came to it, and whether that kept a
   * copy of what a delete took. */
  readonly meets: (page: Page, keeps: boolean) => void;
  readonly stored: boolean;
  readonly out: ReturnType<typeof defer<DeliveryOutcome>>;
  /** For a replay that is refused. */
  onRefused?: () => void;
  state: "waiting" | "taken" | "delivered" | "refused";
}

/** A read of the page that the server has not answered. */
interface Ask {
  /** The page when it was asked for, and the writes that it had. */
  readonly page: Page;
  readonly has: ReadonlySet<Write>;
  readonly known: readonly Write[];
  readonly release: (page: Page) => void;
}

/** An edit, with whether it is made now by what was sent. */
interface Edit {
  /** As its last replay left it, or as it was made. */
  is: AnyEdit;
  made: boolean;
  /** One of its replays was made on texts that had changed since. */
  beside: boolean;
  /** Its replays, by what each is to make of it. */
  replays: { readonly write: Write; readonly makes: boolean }[];
  /** How often the page had been renamed. */
  readonly madeAt: number;
}
interface Pressed { readonly edit: Edit; readonly kind: Kind }

/** What a replay is made over. */
interface Over {
  readonly page: Page;
  /** A move that the answer had is on it twice, since the server had not said
   * that it took it. */
  readonly twice: boolean;
}

const withWrites = (page: Page, writes: readonly Write[]): Page =>
  writes.reduce((p, w) => putAll(p, w.ops), page);

let ticketNo = 0;

export async function runUndo(
  { replica, open = false, lags = false, steps }: Example,
): Promise<{ problems: string[]; reached: Set<string> }> {
  const problems: string[] = [];
  const reached = new Set<string>();
  let renames = 0;
  const pageTitle = () => TITLES[renames % TITLES.length];
  let server: Page = Array.from({ length: BLOCKS }, (_, id) => ({
    id, key: id,
    text: Array.from({ length: WORDS }, (__, w) => `b${id}w${w}`).join(" "),
  }));
  const authors = new BlockAuthors();
  /** Whether it kept a copy of what a delete took. */
  const serverTakes = (ops: readonly BlockOp[], by: typeof TAB): boolean =>
    ops.map((op) => {
      const has = () => pairsOf(subtreeOf(server, idOf(op)));
      const before = has();
      server = putOp(server, op);
      return authors.take(op, by, before, has());
    }).includes(true);
  /** It refuses a whole batch that makes a block it has. */
  const isTaken = ({ ops }: Write): boolean => {
    let page = server;
    return ops.some((op) => {
      const taken = op.op === "create" && isOn(page, idOf(op));
      page = putOp(page, op);
      return taken;
    });
  };
  const writes: Write[] = [];
  let ask: Ask | null = null;
  let read: Over | null = null;
  const stacks: Record<Kind, Edit[]> = { undo: [], redo: [] };
  /** Pressed and not over, in order. */
  const pressed: Pressed[] = [];
  /** How many writes and renames there were when the first of those began its
   * read, and whether it asks the replica. */
  let began = 0;
  let beganAt = 0;
  let fromReplica = false;
  /** Whether no session had the page then, so that it reads it. */
  let reads = false;
  /** Whether its time to wait has run out. */
  let timeUp = false;
  /** Whether its turn has only just come. */
  let isNext = false;
  let made = 0;
  let nextId = BLOCKS;
  const theirs = new Set<string>();
  /** Those of them that need no copy: the server has one, or another device
   * took the word out itself. */
  const settledFor = new Set<string>();
  /** Those that an edit here took out. */
  const cut = new Set<string>();
  /** Those of them that a write of this tab's then put back, while no other
   * device has written in their block since. */
  const putBack = new Set<string>();
  /** Those that one has. */
  const sharedSince = new Set<string>();
  /** Those that another device deleted with their block. */
  const goneThere = new Set<string>();
  /** Those that another device wrote and that a replay owes a copy of. The
   * redo of a delete owes none for one put back here or deleted there: each
   * was taken out by someone who saw it, and is only there because this tab
   * put it back. */
  const owed = (isRedoneDelete: boolean) => new Set([...theirs].filter((word) =>
    !settledFor.has(word) && !(isRedoneDelete
      && (putBack.has(word) || goneThere.has(word)))));
  const wordsOn = (page: Page) =>
    new Set(page.flatMap((row) => wordsOf(row.text)));
  /** The server gets the write. */
  const land = (write: Write) => {
    const had = server;
    write.meets(had, serverTakes(write.ops, TAB));
    for (const word of wordsOn(server)) {
      if (cut.has(word) && !wordsOn(had).has(word)) putBack.add(word);
    }
  };
  /** The blocks that another device changed ever, and since an undo last put
   * them back. */
  const touched = { undo: new Set<number>(), redo: new Set<number>() };
  const touch = (id: number) => {
    touched.undo.add(id);
    touched.redo.add(id);
  };
  /** Those of which a redo was to put back, that were there. */
  const foundThere = new Set<number>();
  const repeated = new Set<string>();
  const noteRepeats = (page: Page) => {
    for (const { text } of page) {
      for (const word of repeatsIn(text)) repeated.add(word);
    }
  };
  /** The notice that is up for the next outline of the page. */
  let said: string | null = null;

  const waiting = () =>
    writes.filter((w) => w.state === "waiting" || w.state === "taken");
  /** The page once the server has every write that this tab made. */
  const mine = () =>
    here(withWrites(server, writes.filter((w) => w.state === "waiting")));
  const outline = new UndoOutline({
    title: pageTitle, replica, server: () => here(server), mine,
    isWaiting: () => waiting().length > 0, heard: putAll,
    rebased: (page) => here(withWrites(page, waiting())),
    problem: (line) => { problems.push(line); },
    reached: (label) => { reached.add(label); },
  });
  /** The page as this tab shows it, for an edit in its outline. */
  const seen = () => outline.shown ?? mine();
  /** The last write that has a notice, with the texts it was made on and
   * left. */
  let noticed: { id: number; was: string; is: string } | null = null;

  const begin = (isAgain = false) => {
    began = writes.length;
    beganAt = renames;
    reads = isAgain || outline.shown === null;
    fromReplica = replica && waiting().length > 0
      && waiting().every((w) => w.stored);
  };
  /** Whether the first replay may wait before it asks the server. */
  const mayWait = () => pressed.length > 0 && ask === null && read === null
    && !timeUp && reads && !fromReplica && waiting().some((w) => w.places);

  /** What the first replay is made over, null while it is not read. The
   * replica answers at once, so with what this tab knows now. A session that
   * has the page by then goes before what was read. */
  const over = (): Over | null => {
    const done = read ?? (!reads || (ask === null && fromReplica)
      ? { page: mine(), twice: false } : null);
    return done && outline.shown
      ? { page: outline.shown, twice: false } : done;
  };

  const next = () => {
    pressed.shift();
    read = null;
    timeUp = false;
    isNext = true;
    begin();
  };

  /** Passes the first replay if what it undoes was never made, or refused.
   * That is asked at its turn, and again once it has read the page. */
  const passIdle = () => {
    for (let [first] = pressed; first; [first] = pressed) {
      if (first.edit.made !== (first.kind === "redo")
          || (!isNext && over() === null)) return;
      reached.add("nothing to reverse");
      next();
    }
  };

  const stopped = ({ edit, kind }: Pressed, { page }: Over) => {
    reached.add(`the ${kind} of a word changed again since`);
    if ("parts" in edit.is && edit.is.parts.some((p) => {
      const word = kind === "undo" ? p.to : p.from;
      return word !== null && wordsOf(textOf(page, p.block)).includes(word);
    })) reached.add("a step with only one of its words changed again");
    if (pressed.length > 1) reached.add("another pressed after one");
    said = `Nothing to ${kind}: it has changed since.`;
    for (const stack of [stacks.undo, stacks.redo]) {
      if (stack.includes(edit)) stack.splice(stack.indexOf(edit), 1);
    }
    next();
  };

  const verdict = ({ edit: { is: edit }, kind }: Pressed, { page }: Over) =>
    verdictOn(edit, kind, page, repeated);

  /** Takes off the replays that told that there is nothing to undo. Each says
   * so once, which is how the harness knows whose the next send is. */
  const passStopped = () => {
    for (; stops < told.mock.calls.length; stops += 1) {
      passIdle();
      const [first] = pressed;
      const on = over();
      if (!first || !on) {
        problems.push("order: one stopped that was not read");
        return;
      }
      if (verdict(first, on) === "sends") {
        problems.push(`order: ${first.kind} was not sent, over ${
          JSON.stringify(on.page)}`);
      }
      stopped(first, on);
    }
    passIdle();
  };

  /** Once the app has done what it can: no replay that is read is left. */
  const pass = () => {
    passStopped();
    isNext = false;
    if (pressed.length > 0 && over()) {
      problems.push(`order: ${pressed[0].kind} is read and did nothing`);
    }
  };

  /** Until the replays pressed are over, or wait for the server. */
  const settled = async () => {
    let idle = false;
    void historyIdle().then(() => { idle = true; });
    for (let i = 0; i < 2000; i++) {
      if (i > 40 && (idle || ask !== null || mayWait())) break;
      await Promise.resolve();
    }
    pass();
  };

  const send = (ops: readonly BlockOp[], isStored: boolean,
                meets: Write["meets"] = () => undefined): WriteTicket => {
    const out = defer<DeliveryOutcome>();
    writes.push({ ops, places: placesIn(ops), meets, stored: isStored, out,
                  state: "waiting" });
    const ticket: WriteTicket = {
      id: ticketIdOf(`undo-prop-${ticketNo++}`), scope: ["page", pageTitle()],
      settled: Promise.resolve(isStored ? { status: "persisted", pending: 1 }
        : { status: "failed", error: "no" }),
      delivered: out.promise,
    };
    trackActiveOutlineWrite(ticket, ops);
    outline.wrote((page) => putAll(page, ops));
    return ticket;
  };
  /** A write that is no replay. The server keeps a copy of what it takes that
   * it was not made on. */
  const sendOwn = (ops: BlockOp[], isStored: boolean) => {
    const meets: Write["meets"] = (page, keeps) => {
      for (const op of ops) {
        const rows = subtreeOf(page, idOf(op));
        const lost = op.op === "delete" ? keeps
          : op.op === "update_text" && op.base_text_hash != null
            && rows.length > 0 && rows[0].text !== op.text
            && op.base_text_hash !== sha256Hex(rows[0].text);
        if (!lost) continue;
        for (const row of op.op === "delete" ? rows : rows.slice(0, 1)) {
          for (const word of wordsOf(row.text)) settledFor.add(word);
        }
      }
    };
    queueAndShow({ enqueue: (all) => send(all, isStored, meets) }, ops,
                 [pageTitle()]);
  };

  /** What was sent, as a write of the page's, and what is wrong with it. */
  const sentBy = (ops: readonly BlockOp[], page: Page) => {
    let wrong: string | null = null;
    let now = page;
    for (const op of ops) {
      const there = isOn(now, idOf(op));
      if (op.op === "update_text") {
        // One that is not there may be on another page.
        if (there && op.base_text_hash !== sha256Hex(textOf(now, idOf(op)))) {
          wrong ??= `base: "${op.text}" was not made over "${
            textOf(now, idOf(op))}"`;
        }
      } else if (op.op !== "create" && op.op !== "delete"
        && !(op.op === "move" && there)) {
        wrong ??= `order: sent ${JSON.stringify(op)}`;
      }
      now = putOp(now, op);
    }
    return { now, wrong, ops, places: placesIn(ops) };
  };

  const wrongReplay = ({ edit: { is: edit }, kind }: Pressed, { page, twice }: Over,
                       sent: ReturnType<typeof sentBy>): string | null => {
    if (sent.wrong !== null) return sent.wrong;
    if ("parts" in edit) {
      if (sent.places) return "order: a text's replay placed a block";
      const wrong = verdictOn(edit, kind, page, repeated) === "stops"
        ? `${kind} was sent over a word changed again since`
        : wrongText(edit, kind, page, repeated, sent.now);
      return wrong && `text: ${wrong}`;
    }
    if (!sent.places) return "order: a block's replay placed nothing";
    const out = takesOut(edit, kind);
    if (out !== null) {
      const rest = withoutSubtree(page, out);
      return pairsOf(sent.now).join() === pairsOf(rest).join() ? null
        : `block: ${kind} did not take out block ${out} alone`;
    }
    const back = putsBack(edit, kind);
    // Nothing can go back under a block that is gone, or where one is: a
    // step can be made before the replays pressed ahead of it are sent.
    if (back !== null && page.some((row) => row.id === back[0].under)
        && !page.some((row) => row.id === back[0].id)) {
      const lacks = back.find((row) => !sent.now.some((r) =>
        r.id === row.id && r.text === row.text && r.under === row.under));
      return lacks === undefined ? null
        : `block: ${kind} did not put back "${lacks.text}"`;
    }
    if (!("moved" in edit) || twice) return null;
    // The session can have a move that the server refused, until it has read
    // the page again. The user goes by what is on screen.
    const truth = outline.showsRefused ? page : mine();
    const is = orderOf(putAll(truth, sent.ops)).join();
    const goal = orderWith(orderOf(truth), edit.moved,
                           kind === "undo" ? edit.wasBefore : edit.putBefore)
      .join();
    return is === goal ? null
      : `place: ${kind} of block ${edit.moved} left ${is}, not ${goal}`;
  };

  /** Judges a replay's delete on what the server has when it gets it, and
   * notes what one puts back. */
  const copies = ({ edit: { is: edit }, kind }: Pressed): Write["meets"] => {
    const id = takesOut(edit, kind);
    const back = putsBack(edit, kind);
    if (back !== null) {
      return (page) => {
        // One that is there, or on another page, is not put back.
        for (const row of back) {
          if (!isOn(page, row.id)) touched.redo.delete(row.id);
          else if (kind === "redo") foundThere.add(row.id);
        }
      };
    }
    if (id === null) return () => undefined;
    return (page, keeps) => {
      const rows = subtreeOf(page, id);
      if (rows.length === 0) return;
      const rule = copyOf(edit, rows, owed(kind === "redo"), touched[kind]);
      const unsettled = new Set([...putBack].filter((w) => !settledFor.has(w)));
      if (kind === "redo"
        && copyOf(edit, rows, unsettled, touched[kind]) === "must") {
        reached.add("a delete's redo takes a word put back here");
      }
      if (keeps) {
        for (const row of rows) {
          for (const word of wordsOf(row.text)) settledFor.add(word);
        }
      }
      const what = kind === "undo" ? "a new block's undo" : "a delete's redo";
      if (rule === "must") {
        reached.add(`${what} takes another device's words`);
        if (rows.some((row) => wordsOf(row.text).some((w) => cut.has(w)))) {
          reached.add("words that this tab had cut are in it");
        }
        if (kind === "redo" && rows.some((row) =>
          wordsOf(row.text).some((w) => sharedSince.has(w)))) {
          reached.add("one put back here, its block written in since");
        }
        if (rows.slice(1).some((row) => wordsOf(row.text)
          .some((word) => theirs.has(word)))) {
          reached.add("another device's words are under the block");
        }
        if (rows[0].away && rows.every((row) => foundThere.has(row.id))) {
          reached.add("a redo found them there, moved to another page");
        }
      }
      if (rule === "never") {
        reached.add(`${what} takes nothing of another device's`);
        if (rows.length > 1) reached.add("this tab's blocks are under it");
      }
      if (rule === "must" && !keeps) {
        problems.push(`copy: none of ${JSON.stringify(rows)}`);
      } else if (rule === "never" && keeps) {
        problems.push(`copy: one of this tab's own ${JSON.stringify(rows)}`);
      }
    };
  };

  /** Judges a replay's texts on what the server has when it gets them. */
  const textCopies = ({ edit: { is: edit }, kind }: Pressed, { page }: Over,
                      ops: readonly BlockOp[]): Write["meets"] => (now) => {
    if (!("parts" in edit)) return;
    for (const id of new Set(edit.parts.map((p) => p.block))) {
      const row = now.find((r) => r.id === id);
      if (row === undefined) continue;
      let [text, keeps] = [row.text, false];
      for (const op of ops) {
        if (op.op !== "update_text" || op.uid !== uid(id)) continue;
        keeps ||= op.base_text_hash != null
          && op.base_text_hash !== sha256Hex(text);
        text = op.text;
      }
      const isThere = page.some((r) => r.id === id);
      const rule = copyOfText(row.text, text,
        textOf(isThere ? page : kind === "undo" ? edit.after : edit.before, id),
        owed(false));
      if (!isThere) {
        reached.add("a text goes to a block on another page");
        if (rule === "must") {
          reached.add("one that another device wrote in there");
        }
      }
      if (keeps) for (const word of wordsOf(row.text)) settledFor.add(word);
      if (rule === "must" && !keeps) {
        problems.push(`copy: none of "${row.text}", now "${text}"`);
      } else if (rule === "never" && keeps) {
        problems.push(`copy: one of "${row.text}", which it was made on`);
      }
    }
  };

  const noteReplay = ({ edit: of, kind }: Pressed, { page, twice }: Over,
                      now: Page) => {
    const edit = of.is;
    if ("moved" in edit) {
      reached.add(`the ${kind} of a move`);
      if (twice) reached.add("a move put on an answer that had it");
    }
    const back = putsBack(edit, kind);
    if (back?.some((row) => wordsOf(row.text).some((w) => theirs.has(w)))) {
      reached.add(`${kind} puts back another device's words with a block`);
    }
    if (!("parts" in edit)) return;
    const parts = edit.parts.filter((p) => isOn(page, p.block));
    const was = kind === "undo" ? edit.after : edit.before;
    if (parts.length < edit.parts.length && parts.length > 0) {
      reached.add(`the ${kind} of a step with one of its blocks gone`);
      if (of.beside) reached.add("and that after one beside another change");
    }
    if (parts.length === 0) return;
    if (of.beside && parts.every((p) =>
      textOf(page, p.block) === textOf(was, p.block))) {
      reached.add(`${kind} straight after one beside another change`);
    }
    if (parts.some((p) => textOf(page, p.block) !== textOf(was, p.block))) {
      of.beside = true;
      reached.add(`${kind} beside another change`);
      if (outline.isOpen) reached.add("one beside another, on an open outline");
      if (parts.some((p) => p.how !== "swap")) {
        reached.add(`${kind} of a word added or cut, beside another change`);
      }
      const texts = parts.map((p) => wordsOf(textOf(page, p.block)));
      if (texts.some((words) => new Set(words).size < words.length)) {
        reached.add("made in a text with a word twice");
      }
    }
    if (parts.every((p) => textOf(page, p.block) === textOf(now, p.block))) {
      reached.add("the words are as they were already");
    }
  };

  const told = vi.spyOn(notices, "nothingTo");
  told.mockClear();
  let stops = 0;
  const sync = makeSync();
  sync.enqueue = (ops, scope) => {
    passStopped();
    const [first] = pressed;
    const named = [...(scope ?? []).slice(1), // after its kind
      ...ops.flatMap((op) => ("page_title" in op ? [op.page_title] : []))];
    const wrongName = named.find((name) => name != null && name !== pageTitle());
    if (wrongName !== undefined) {
      problems.push(`title: sent to "${wrongName}", not "${pageTitle()}"`);
    }
    const on = over();
    if (outline.shown !== null) {
      reached.add(outline.isOpen ? "a replay on an open outline"
        : "a replay on a page just left, with a write out");
    }
    const sent = sentBy(ops, on?.page ?? mine());
    if (!first || !on) {
      problems.push(`order: sent ${JSON.stringify(ops)}, not asked for`);
      return send(ops, true);
    }
    const wrong = wrongReplay(first, on, sent);
    if (wrong !== null) problems.push(wrong);
    noteReplay(first, on, sent.now);
    noteRepeats(sent.now);
    const ticket = send(ops, true, "parts" in first.edit.is
      ? textCopies(first, on, ops) : copies(first));
    const { edit, kind } = first;
    if (renames > edit.madeAt) {
      reached.add(`the ${kind} of an edit made under another title`);
    }
    edit.is = asReplayed(edit.is, kind, on.page, sent.now);
    const write = writes.at(-1)!;
    edit.replays.push({ write, makes: kind === "redo" });
    edit.made = kind === "redo";
    write.onRefused = () => {
      reached.add(`the ${kind} of an edit is refused`);
      if (kind === "redo") {
        for (const row of putsBack(edit.is, kind) ?? []) {
          if (isOn(server, row.id)) foundThere.add(row.id);
        }
      }
      const taken = edit.replays.filter((r) => r.write.state !== "refused");
      // As the last that was not refused left it.
      edit.made = taken.at(-1)?.makes ?? true;
      if (edit.replays.slice(-2).every((r) => !taken.includes(r))
        && edit.replays.length > 1) {
        reached.add("an undo and its redo are both refused");
      }
    };
    next();
    return ticket;
  };

  resetHistory();
  resetKnownPages();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setOfflineGateway(replica ? {
    offline: () => false,
    handle: () => {
      reached.add("the replica answers");
      const page = here(withWrites(server, writes.filter((w) =>
        w.state === "waiting" && w.stored)));
      return Promise.resolve(
        { handled: true, body: pagePayload(pageTitle(), blocksOf(page)) });
    },
  } : null);
  const has = () => new Set(writes.filter((w) =>
    w.state === "taken" || w.state === "delivered"));
  vi.stubGlobal("fetch", (url: string) => new Promise((resolve) => {
    const askedOf = pageTitle();
    if (!url.endsWith(encodeURIComponent(askedOf))) {
      problems.push(`title: asked for ${url}, not "${askedOf}"`);
    }
    if (writes.length === began && mayWait()) {
      problems.push("early: asked while a move was waiting");
    }
    ask = { page: here(server), has: has(), known: waiting(), release: (page) => {
      resolve(jsonResponse(pagePayload(askedOf, blocksOf(page))));
    } };
  }));

  const answer = async (late: boolean) => {
    if (ask === null) {
      if (outline.answer(late)) await settled();
      return;
    }
    const { known, release } = ask;
    const [page, had] = late ? [here(server), has()] : [ask.page, ask.has];
    ask = null;
    const kept = known.filter((w) => w.state !== "refused");
    if (kept.length < known.length) {
      reached.add("a write refused while the page is read");
    }
    if (kept.some((w) => w.state === "delivered")) {
      reached.add("a write delivered while the page is read");
    }
    const newer = writes.slice(began);
    if (newer.length > 0) {
      reached.add("a write made while the page is read");
      if (newer.every((w) => w.state === "delivered")) {
        reached.add("a write made and delivered while the page is read");
      }
    }
    const again = kept.some((w) => w.places && w.state === "delivered");
    if (again) reached.add("a move delivered while the page is read");
    if (newer.length > 0 || again || beganAt !== renames) begin(true);
    else {
      if (kept.some((w) => !had.has(w))) {
        reached.add("made over a waiting write the server lacks");
      }
      read = { page: withWrites(page, kept),
               twice: timeUp && kept.some((w) => w.places && had.has(w)) };
    }
    release(page);
    await settled();
  };

  /** What is done to a text, and the text it leaves. */
  const edited = (page: Page, { block: id, how, at }: Aim,
                  name: string): [Page, Part] => {
    const [words, part] =
      editWords(wordsOf(textOf(page, id)), id, how, at, name);
    const then = withText(page, id, words.join(" "));
    noteRepeats(then);
    return [then, part];
  };
  const textOps = (page: Page, ids: readonly number[]): BlockOp[] =>
    ids.map((id) => ({ op: "update_text", uid: uid(id),
                       text: textOf(page, id) }));

  /** The block that a step is aimed at, counted from the newest. */
  const aimed = (page: Page, n: number): number =>
    page.at(-1 - n % page.length)!.id;
  const newRow = (page: Page, n: number, text: string): Row => {
    const under = aimed(page, n);
    return { id: nextId++, under, text,
             key: page.filter((row) => row.under === under).length };
  };
  const createOp = (row: Row): BlockOp => ({
    op: "create", uid: uid(row.id), page_title: pageTitle(),
    parent_uid: uid(row.under!), order_idx: orderIdxOf(row.key),
    text: row.text });

  const command = (page: Page, ops: BlockOp[], isStored: boolean) => {
    const before = blocksOf(page);
    const plan = planCommand(before, null, (blocks) => (
      { blocks: applyOps(blocks, ops, pageTitle()), focus: null, ops }),
    pageTitle(), null, []);
    sendOwn(plan.wireOps, isStored);
    return plan.entry!;
  };
  const record = (entry: ReturnType<typeof command>, edit: AnyEdit) => {
    recordHistory(entry);
    stacks.undo.push({ is: edit, made: true, beside: false,
                       replays: [], madeAt: renames });
    stacks.redo = [];
  };

  const tell = (ops: readonly BlockOp[]) => {
    outline.sends(ops);
    if (!lags) outline.hear();
  };
  const refuse = (first: Write) => {
    first.state = "refused";
    for (const word of wordsOn(putAll(server, first.ops))) {
      if (cut.has(word) && !wordsOn(server).has(word)) {
        reached.add("a word cut here stays off, its return refused");
      }
    }
    for (const op of first.ops) {
      if (op.op !== "update_text") reached.add(`a ${op.op} is refused`);
      // The block is there before and after, so its record must stay as it is.
      const has = pairsOf(subtreeOf(server, idOf(op)));
      if (op.op === "create") authors.take(op, TAB, has, has);
    }
    first.onRefused?.();
    first.out.resolve({ status: "failed",
                        error: first.places ? REFUSED_PLACES : "no" });
    outline.repair();
  };

  const step = async (s: Step) => {
    switch (s.t) {
      case "edit": case "write": {
        made += 1;
        const page = s.t === "edit" ? seen() : mine();
        const parts: Part[] = [];
        const ops: BlockOp[] = [];
        let after = page;
        for (const [i, one] of [s, s.t === "edit" ? s.with : null].entries()) {
          if (one === null) continue;
          const on = { ...one, block: aimed(page, one.block) };
          const [then, part] = edited(after, on, `n${made}${"ab"[i]}`);
          after = then;
          parts.push(part);
          if (part.from !== null && theirs.has(part.from)) cut.add(part.from);
          ops.push(...textOps(after, [on.block]));
        }
        const entry = command(page, ops, s.stored);
        if (s.t === "edit") record(entry, { parts, before: page, after });
        else {
          const [{ block: id }] = parts;
          noticed = { id, was: textOf(page, id), is: textOf(after, id) };
        }
        break;
      }
      case "unwrite": {
        if (noticed === null) break;
        const { id, was, is } = noticed;
        noticed = null;
        const ops: BlockOp[] = [{ op: "update_text", uid: uid(id), text: was,
                                  base_text_hash: sha256Hex(is),
                                  page_title: pageTitle() }];
        if (wordsOf(was).some((word) => theirs.has(word)
          && !wordsOf(is).includes(word))) {
          reached.add("a notice's Undo puts another device's word back");
        }
        sendOwn(ops, s.stored);
        noteRepeats(mine());
        break;
      }
      case "away": case "gone": {
        const id = aimed(here(server), s.block);
        // The blocks at the top stay, for the moves.
        if (id < BLOCKS) break;
        if (s.t === "away") {
          server = withAway(server, id);
          tell([{ op: "move", uid: uid(id), parent_uid: null,
                  page_title: ELSEWHERE, order_idx: orderIdxOf(0) }]);
        } else {
          for (const word of wordsOn(subtreeOf(server, id))) goneThere.add(word);
          const ops: BlockOp[] = [{ op: "delete", uid: uid(id) }];
          serverTakes(ops, OTHER);
          tell(ops);
        }
        break;
      }
      case "move": {
        const page = seen();
        const order = orderOf(page);
        const others = order.filter((id) => id !== s.block);
        const was = order.indexOf(s.block);
        // Always to another place.
        const to = (was + 1 + s.at % (BLOCKS - 1)) % BLOCKS;
        const putBefore = others[to] ?? null;
        const entry = command(page, [{ op: "move", uid: uid(s.block),
          parent_uid: null,
          order_idx: orderIdxOf(keyFor(page, s.block, putBefore)) }], s.stored);
        record(entry, { moved: s.block, wasBefore: others[was] ?? null,
                        putBefore });
        break;
      }
      case "other": {
        made += 1;
        const on = { ...s, block: aimed(server, s.block) };
        theirs.add(`x${made}`);
        touch(on.block);
        for (const word of wordsOf(textOf(server, on.block))) {
          if (putBack.delete(word)) sharedSince.add(word);
        }
        const [after, { from }] = edited(server, on, `x${made}`);
        const ops = textOps(after, [on.block]);
        serverTakes(ops, OTHER);
        tell(ops);
        if (from !== null && !wordsOf(textOf(server, on.block)).includes(from)) {
          settledFor.add(from);
        }
        reached.add("another device's write");
        break;
      }
      case "theirs": {
        made += 1;
        theirs.add(`x${made}`);
        const row = newRow(server, s.block, `x${made}`);
        touch(row.id);
        serverTakes([createOp(row)], OTHER);
        tell([createOp(row)]);
        break;
      }
      case "make": case "cell": {
        made += 1;
        const page = s.t === "make" ? seen() : mine();
        const row = newRow(page, s.block, `n${made}a n${made}b`);
        const entry = command(page, [createOp(row)], s.stored);
        if (s.t === "make") record(entry, { makes: [row] });
        break;
      }
      case "remove": {
        const page = seen();
        const id = aimed(page, s.block);
        // The blocks at the top stay, for the moves.
        if (id < BLOCKS) break;
        const removes = subtreeOf(page, id);
        record(command(page, [{ op: "delete", uid: uid(id) }], s.stored),
               { removes });
        break;
      }
      case "undo": case "redo": {
        const edit = stacks[s.t].pop();
        if (edit) {
          if (pressed.length > 0) reached.add("pressed while a replay is out");
          else {
            isNext = true;
            begin();
          }
          stacks[s.t === "undo" ? "redo" : "undo"].push(edit);
          pressed.push({ edit, kind: s.t });
        }
        const did = s.t === "undo" ? performUndo(sync) : performRedo(sync);
        if (did !== (edit !== undefined)) {
          problems.push(`order: ${s.t} ${did ? "took an edit" : "found none"}`);
        }
        break;
      }
      case "take": {
        const first = writes.find((w) => w.state === "waiting");
        if (!first || isTaken(first) || outline.isRepairing) break;
        first.state = "taken";
        land(first);
        if (first.places && pressed.length > 0) {
          reached.add("a move that the server has and has not said so");
        }
        break;
      }
      case "deliver": case "refuse": {
        const [first] = waiting();
        if (!first || outline.isRepairing
          || (s.t === "refuse" && first.state === "taken")) break;
        if (s.t === "refuse" || (first.state === "waiting" && isTaken(first))) {
          refuse(first);
          break;
        }
        if (first.state === "waiting") {
          land(first);
        }
        first.state = "delivered";
        first.out.resolve({ status: "delivered" });
        break;
      }
      case "rename": {
        if (ask !== null) reached.add("renamed while the page is read");
        if (waiting().length > 0) reached.add("renamed while a write waits");
        outline.hear();
        const from = pageTitle();
        renames += 1;
        followRename(from, pageTitle(), false);
        outline.renamed();
        break;
      }
      case "open": outline.open(); break;
      case "close": outline.close(); break;
      case "hear": outline.hear(); break;
      case "limit": await runOut(); break;
      case "answer": await answer(s.late); break;
    }
    await settled();
  };

  const runOut = async () => {
    if (!mayWait()) return;
    reached.add("the time to wait for a move runs out");
    timeUp = true;
    await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS);
    await settled();
  };

  /** What an outline of the page would say if it were opened now. */
  const heard = () => {
    let notice = outline.takeNotice();
    if (!outline.isOpen) {
      registerOutlineHistory(pageTitle(), {
        flushPending: () => true, applyFocus: () => undefined,
        showNotice: (text) => { notice = text; },
        clearNotice: () => undefined,
      })();
    }
    if (notice !== said) {
      problems.push(`notice: ${notice ?? "none"}, not ${said ?? "none"}`);
    }
    said = null;
  };

  try {
    if (open) outline.open();
    for (const s of steps) {
      await step(s);
      heard();
      outline.check();
      if (problems.length > 0) return { problems: [...problems], reached };
    }
    // Nothing is delivered any more, so one that waits for that is stuck,
    // unless it is a move and its time has not run out.
    while ((ask !== null || mayWait()) && problems.length === 0) {
      await (ask === null ? runOut() : answer(false));
      heard();
      outline.check();
    }
    // The server gets the rest.
    for (const w of writes.filter((one) => one.state === "waiting")) {
      if (!isTaken(w)) land(w);
      w.state = "taken";
    }
    if (pressed.length > 0 && problems.length === 0) {
      problems.push(`stuck: ${pressed.length} replays were never sent`);
    }
    return { problems: [...problems], reached };
  } finally {
    // A write left waiting would be on the next example's page, and a replay
    // that ends now makes one more. One may wait for its time to run out.
    let idle = false;
    void historyIdle().then(() => { idle = true; });
    outline.close();
    while (!idle || waiting().length > 0 || ask !== null
      || outline.isReading || outline.isRepairing) {
      for (const w of waiting()) {
        w.state = "delivered";
        w.out.resolve({ status: "delivered" });
      }
      await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS);
      await answer(false);
      await settled();
    }
    resetHistory();
    resetKnownPages();
    setOfflineGateway(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}
