// pattern: Imperative Shell
// The undo property for a page that no outline shows: edits made in it are
// undone and redone while this tab's own writes to it are waiting, taken by
// the server but not said to be, delivered or refused, through the real undo
// manager and the read it makes. undoModel.ts says what a replay may make of a
// page. This file keeps what the server has, what each read of it holds, and
// so what every replay must be made over.
import * as fc from "fast-check";
import { vi } from "vitest";
import { REFRESH_WAIT_MS } from "../../api/client";
import type { BlockOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { setOfflineGateway } from "../../api/offlineGateway";
import { planCommand } from "../../outline/command";
import * as notices from "../../outline/notices";
import { trackActiveOutlineWrite } from "../../outline/outlineSessions";
import { applyOps } from "../../outline/tree";
import { runNoticeUndo } from "../../outline/ownWrites";
import { historyIdle, performRedo, performUndo, recordHistory,
         registerOutlineHistory, resetHistory } from "../../outline/undoManager";
import { sha256Hex } from "../../replica/sha256";
import { subtreeHash } from "../../replica/subtreeHash";
import type { DeliveryOutcome, WriteTicket } from "../../sync/opQueue";
import { block, defer, jsonResponse, makeSync,
         pagePayload } from "../../test-helpers";
import { canonicalTitleOf, orderIdxOf, ticketIdOf,
         uidOf } from "../../test-mint";
import { asReplayed, copyOf, copyOfText, editWords, here, isOn, keyFor,
         orderOf, orderWith, putsBack, repeatsIn, subtreeOf, takesOut, textOf,
         verdictOn, withAway, withBlock, withPlace, withText, withoutSubtree,
         wordsOf, wrongText, type AnyEdit, type How, type Kind,
         type Page, type Part, type Row } from "./undoModel";

/** `block` counts through those that are there. */
interface Aim { readonly block: number; readonly how: How; readonly at: number }

export type Step =
  /** An edit in the page's outline, made before the page was left. */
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
  readonly steps: readonly Step[];
}

const PAGE = canonicalTitleOf("Undo Property");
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
/** A replay with what lets it be sent. */
const replayed = (t: Kind): Step[] =>
  [{ t }, ...DELIVERED, { t: "limit" },
   { t: "answer", late: true }];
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
/** An undo and its redo that the server both refuses. */
const refusedScene: fc.Arbitrary<Step[]> = fc.record({
  edit: fc.record({ t: fc.constant("edit" as const), ...aim, stored,
                    with: fc.constant(null) }),
  last: fc.constantFrom<Kind>("undo", "undo", "redo"),
}).map(({ edit, last }) => {
  const read: Step[] = [{ t: "limit" }, { t: "answer", late: true }];
  return [edit, ...DELIVERED, { t: "undo" }, ...read, { t: "redo" }, ...read,
          { t: "refuse" }, { t: "refuse" }, ...replayed(last)];
});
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
  replica: fc.boolean(),
  steps: fc.array(fc.oneof(
    { weight: 72, arbitrary: stepArb.map((step) => [step]) },
    { weight: 3, arbitrary: scene },
    { weight: 1, arbitrary: cutScene },
    { weight: 3, arbitrary: backScene },
    { weight: 1, arbitrary: unwriteScene },
    { weight: 1, arbitrary: awayScene },
    { weight: 1, arbitrary: goneScene },
    { weight: 1, arbitrary: refusedScene }), { maxLength: 24, size: "max" })
    .map((steps) => steps.flat()),
});

const uid = (id: number) => uidOf(`tuid-${id}`);

const blocksOf = (page: Page, under?: number): BlockNode[] =>
  page.filter((row) => row.under === under).map(({ id, key, text }) =>
    block(`tuid-${id}`, text, { order_idx: orderIdxOf(key),
                                children: blocksOf(page, id) }));
const pairsOf = (rows: Page) =>
  rows.map((row): [string, string] => [uid(row.id), row.text]);

interface Write {
  readonly putOn: (page: Page) => Page;
  /** Whether it makes, moves or deletes a block. */
  readonly places: boolean;
  readonly refusable: boolean;
  /** Looks at what the server has when it comes to it. */
  readonly meets: (page: Page) => void;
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
  writes.reduce((p, w) => w.putOn(p), page);

let ticketNo = 0;

export async function runUndo(
  { replica, steps }: Example,
): Promise<{ problems: string[]; reached: Set<string> }> {
  const problems: string[] = [];
  const reached = new Set<string>();
  let server: Page = Array.from({ length: BLOCKS }, (_, id) => ({
    id, key: id,
    text: Array.from({ length: WORDS }, (__, w) => `b${id}w${w}`).join(" "),
  }));
  const writes: Write[] = [];
  let ask: Ask | null = null;
  let read: Over | null = null;
  const stacks: Record<Kind, Edit[]> = { undo: [], redo: [] };
  /** Pressed and not over, in order. */
  const pressed: Pressed[] = [];
  /** How many writes there were when the first of those began its read, and
   * whether it asks the replica. */
  let began = 0;
  let fromReplica = false;
  /** Whether its time to wait has run out. */
  let timeUp = false;
  /** Whether its turn has only just come. */
  let isNext = false;
  let made = 0;
  let nextId = BLOCKS;
  let refusals = 0;
  const theirs = new Set<string>();
  /** Those of them that need no copy: the server has one, or another device
   * took the word out itself. */
  const settledFor = new Set<string>();
  /** Those that an edit here took out. */
  const cut = new Set<string>();
  /** Those of them that the server refused to have put back since. A replay
   * can still put a block back as this tab showed it, with the word in it. */
  const refusedBack = new Set<string>();
  /** Those that another device deleted with their block. */
  const goneThere = new Set<string>();
  /** Those that another device wrote and that a replay owes a copy of. Only
   * the redo of a delete owes none for the two above. */
  const owed = (isRedoneDelete: boolean) => new Set([...theirs].filter((word) =>
    !settledFor.has(word) && !(isRedoneDelete
      && (refusedBack.has(word) || goneThere.has(word)))));
  const wordsOn = (page: Page) =>
    new Set(page.flatMap((row) => wordsOf(row.text)));
  /** The server gets the write. */
  const land = (write: Write) => {
    write.meets(server);
    server = write.putOn(server);
    if (!write.refusable) return;
    for (const word of wordsOn(server)) refusedBack.delete(word);
  };
  /** The blocks that another device changed ever, and since an undo last put
   * them back. */
  const touched = { undo: new Set<number>(), redo: new Set<number>() };
  const touch = (id: number) => {
    touched.undo.add(id);
    touched.redo.add(id);
  };
  /** The blocks that another device ever wrote in. An earlier text put back
   * there may be one that this tab did not make, and then neither is what it
   * makes of that. */
  const visited = new Set<number>();
  const putEarlier = (id: number) => { if (visited.has(id)) touch(id); };
  /** The blocks that another device took from under one that a step made, and
   * those they were under. A replay's delete can leave a copy of them that
   * nobody needs. */
  const strays = new Set<number>();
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
  /** The last write that has a notice, with the texts it was made on and
   * left. */
  let noticed: { id: number; was: string; is: string } | null = null;

  const begin = () => {
    began = writes.length;
    fromReplica = replica && waiting().length > 0
      && waiting().every((w) => w.stored);
  };
  /** Whether the first replay may wait before it asks the server. */
  const mayWait = () => pressed.length > 0 && ask === null && read === null
    && !timeUp && !fromReplica && waiting().some((w) => w.places);

  /** What the first replay is made over, null while it is not read. The
   * replica answers at once, so with what this tab knows now. */
  const over = (): Over | null => read ?? (ask === null && fromReplica
    ? { page: mine(), twice: false } : null);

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

  const send = (putOn: Write["putOn"], places: boolean, isStored: boolean,
                ops: readonly BlockOp[],
                meets: Write["meets"] = () => undefined): WriteTicket => {
    const out = defer<DeliveryOutcome>();
    writes.push({ putOn, places, meets,
                  refusable: ops.every((op) =>
                    op.op === "move" || op.op === "update_text"), stored: isStored, out,
                  state: "waiting" });
    const ticket: WriteTicket = {
      id: ticketIdOf(`undo-prop-${ticketNo++}`), scope: ["page", PAGE],
      settled: Promise.resolve(isStored ? { status: "persisted", pending: 1 }
        : { status: "failed", error: "no" }),
      delivered: out.promise,
    };
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };

  /** What was sent, as a write of the page's, and what is wrong with it. */
  const sentBy = (ops: readonly BlockOp[], page: Page) => {
    let wrong: string | null = null;
    const puts: Write["putOn"][] = [];
    let now = page;
    for (const op of ops) {
      const id = "uid" in op ? Number(op.uid.slice("tuid-".length)) : NaN;
      const there = now.some((row) => row.id === id);
      let put: Write["putOn"];
      if (op.op === "create") {
        const under = op.parent_uid == null ? undefined
          : Number(op.parent_uid.slice("tuid-".length));
        const row: Row = { id, under, key: op.order_idx, text: op.text };
        put = (p) => withBlock(p, row);
      } else if (!there) {
        if (op.op === "move") wrong ??= `order: sent ${JSON.stringify(op)}`;
        // It may be on another page.
        if (op.op === "update_text") puts.push((p) => withText(p, id, op.text));
        if (op.op === "delete") puts.push((p) => withoutSubtree(p, id));
        continue;
      } else if (op.op === "move") {
        put = (p) => withPlace(p, id, op.order_idx);
      } else if (op.op === "delete") {
        put = (p) => withoutSubtree(p, id);
      } else if (op.op === "update_text") {
        if (op.base_text_hash !== sha256Hex(textOf(now, id))) {
          wrong ??= `base: "${op.text}" was not made over "${
            textOf(now, id)}"`;
        }
        put = (p) => withText(p, id, op.text);
      } else {
        wrong ??= `order: sent ${JSON.stringify(op)}`;
        continue;
      }
      puts.push(put);
      now = put(now);
    }
    const putOn = (p: Page) => puts.reduce((on, put) => put(on), p);
    return { putOn, now, wrong, ops,
             places: ops.some((op) => op.op !== "update_text") };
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
    const truth = mine();
    const is = orderOf(sent.putOn(truth)).join();
    const goal = orderWith(orderOf(truth), edit.moved,
                           kind === "undo" ? edit.wasBefore : edit.putBefore)
      .join();
    return is === goal ? null
      : `place: ${kind} of block ${edit.moved} left ${is}, not ${goal}`;
  };

  /** Judges a replay's delete on what the server has when it gets it, and
   * notes what one puts back. */
  const copies = ({ edit: { is: edit }, kind }: Pressed,
                  { page: on, twice }: Over,
                  ops: readonly BlockOp[]): Write["meets"] => {
    const id = takesOut(edit, kind);
    const back = putsBack(edit, kind);
    if (back !== null) {
      return (page) => {
        // One that is there, or on another page, is not put back.
        for (const row of back) {
          if (!page.some((r) => r.id === row.id)) touched.redo.delete(row.id);
        }
      };
    }
    if (id === null) return () => undefined;
    const refused = refusals;
    // Off the page nothing shows that a text of this tab's was refused, and
    // one put on twice hides what came after it.
    const unseen = twice
      || (refused > 0 && !on.some((row) => row.id === id));
    return (page) => {
      const rows = subtreeOf(page, id);
      const op = ops.find((o) => o.op === "delete");
      if (rows.length === 0 || op?.op !== "delete") return;
      const keeps = op.base_subtree_hash != null
        && op.base_subtree_hash !== subtreeHash(pairsOf(rows));
      const rule = copyOf(edit, rows, owed(kind === "redo"), touched[kind]);
      if (keeps) {
        for (const row of rows) {
          for (const word of wordsOf(row.text)) settledFor.add(word);
        }
      }
      // One refused since took text with it that this delete goes by.
      if (refused !== refusals) return;
      const what = kind === "undo" ? "a new block's undo" : "a delete's redo";
      if (rule === "must") {
        reached.add(`${what} takes another device's words`);
        if (rows.some((row) => wordsOf(row.text).some((w) => cut.has(w)))) {
          reached.add("words that this tab had cut are in it");
        }
        if (rows.slice(1).some((row) => wordsOf(row.text)
          .some((word) => theirs.has(word)))) {
          reached.add("another device's words are under the block");
        }
      }
      if (rule === "never") {
        reached.add(`${what} takes nothing of another device's`);
        if (rows.length > 1) reached.add("this tab's blocks are under it");
      }
      if (rule === "must" && !keeps) {
        problems.push(`copy: none of ${JSON.stringify(rows)}`);
      } else if (rule === "never" && keeps && !unseen
        && ![...strays].some((s) => subtreeOf(page, s).includes(rows[0]))) {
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
      putEarlier(id);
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
  sync.enqueue = (ops) => {
    passStopped();
    const [first] = pressed;
    const on = over();
    const sent = sentBy(ops, on?.page ?? mine());
    if (!first || !on) {
      problems.push(`order: sent ${JSON.stringify(ops)}, not asked for`);
      return send(sent.putOn, sent.places, true, ops);
    }
    const wrong = wrongReplay(first, on, sent);
    if (wrong !== null) problems.push(wrong);
    noteReplay(first, on, sent.now);
    noteRepeats(sent.now);
    const ticket = send(sent.putOn, sent.places, true, ops,
                        "parts" in first.edit.is ? textCopies(first, on, ops)
                          : copies(first, on, ops));
    const { edit, kind } = first;
    edit.is = asReplayed(edit.is, kind, on.page, sent.now);
    const write = writes.at(-1)!;
    edit.replays.push({ write, makes: kind === "redo" });
    edit.made = kind === "redo";
    write.onRefused = () => {
      reached.add(`the ${kind} of an edit is refused`);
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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setOfflineGateway(replica ? {
    offline: () => false,
    handle: () => {
      reached.add("the replica answers");
      const page = here(withWrites(server, writes.filter((w) =>
        w.state === "waiting" && w.stored)));
      return Promise.resolve(
        { handled: true, body: pagePayload(PAGE, blocksOf(page)) });
    },
  } : null);
  const has = () => new Set(writes.filter((w) =>
    w.state === "taken" || w.state === "delivered"));
  vi.stubGlobal("fetch", () => new Promise((resolve) => {
    if (writes.length === began && mayWait()) {
      problems.push("early: asked while a move was waiting");
    }
    ask = { page: here(server), has: has(), known: waiting(), release: (page) => {
      resolve(jsonResponse(pagePayload(PAGE, blocksOf(page))));
    } };
  }));

  const answer = async (late: boolean) => {
    if (ask === null) return;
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
    if (newer.length > 0 || again) begin();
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
    op: "create", uid: uid(row.id), page_title: PAGE,
    parent_uid: uid(row.under!), order_idx: orderIdxOf(row.key),
    text: row.text });

  const command = (page: Page, ops: BlockOp[], isStored: boolean) => {
    const before = blocksOf(page);
    const plan = planCommand(before, null, (blocks) => (
      { blocks: applyOps(blocks, ops, PAGE), focus: null, ops }),
    PAGE, null, []);
    const { putOn, places } = sentBy(plan.wireOps, page);
    send(putOn, places, isStored, plan.wireOps);
    return plan.entry!;
  };
  const record = (entry: ReturnType<typeof command>, edit: AnyEdit) => {
    recordHistory(entry);
    stacks.undo.push({ is: edit, made: true, beside: false,
                       replays: [] });
    stacks.redo = [];
  };

  const step = async (s: Step) => {
    switch (s.t) {
      case "edit": case "write": {
        made += 1;
        const page = mine();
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
                                  page_title: PAGE }];
        if (wordsOf(was).some((word) => theirs.has(word)
          && !wordsOf(is).includes(word))) {
          reached.add("a notice's Undo puts another device's word back");
        }
        const meets = () => { putEarlier(id); };
        runNoticeUndo({ replays: ops, run: () => {
          send((p) => withText(p, id, was), false, s.stored, ops, meets);
        } });
        noteRepeats(mine());
        break;
      }
      case "away": case "gone": {
        const id = aimed(here(server), s.block);
        // The blocks at the top stay, for the moves.
        if (id < BLOCKS) break;
        // This tab may delete what it was under and put that back. It then
        // takes this one to have gone and come back with it.
        const under = (of: number) => server.find((r) => r.id === of)?.under;
        for (let up = under(id); up !== undefined && up >= BLOCKS;
          up = under(up)) {
          strays.add(up);
          strays.add(id);
        }
        if (s.t === "gone") {
          for (const row of subtreeOf(server, id)) {
            for (const word of wordsOf(row.text)) goneThere.add(word);
          }
        }
        server = s.t === "away" ? withAway(server, id)
          : withoutSubtree(server, id);
        break;
      }
      case "move": {
        const page = mine();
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
        visited.add(on.block);
        touch(on.block);
        const [after, { from }] = edited(server, on, `x${made}`);
        server = after;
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
        visited.add(row.id);
        touch(row.id);
        server = withBlock(server, row);
        break;
      }
      case "make": case "cell": {
        made += 1;
        const page = mine();
        const row = newRow(page, s.block, `n${made}a n${made}b`);
        const entry = command(page, [createOp(row)], s.stored);
        if (s.t === "make") record(entry, { makes: [row] });
        break;
      }
      case "remove": {
        const page = mine();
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
        if (!first) break;
        first.state = "taken";
        land(first);
        if (first.places && pressed.length > 0) {
          reached.add("a move that the server has and has not said so");
        }
        break;
      }
      case "deliver": case "refuse": {
        const [first] = waiting();
        // Refusing one that makes or deletes a block is not covered: the
        // steps after it would be of blocks that are not there.
        if (!first || (s.t === "refuse"
          && (first.state === "taken" || !first.refusable))) break;
        if (s.t === "refuse") {
          refusals += 1;
          first.state = "refused";
          for (const word of wordsOn(first.putOn(server))) {
            if (cut.has(word) && !wordsOn(server).has(word)) {
              refusedBack.add(word);
              reached.add("a word cut here stays off, its return refused");
            }
          }
          first.onRefused?.();
          first.out.resolve({ status: "failed", error: "no" });
          break;
        }
        if (first.state === "waiting") {
          land(first);
        }
        first.state = "delivered";
        first.out.resolve({ status: "delivered" });
        break;
      }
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
    let notice: string | null = null;
    registerOutlineHistory(PAGE, {
      flushPending: () => true, applyFocus: () => undefined,
      showNotice: (text) => { notice = text; },
      clearNotice: () => undefined,
    })();
    if (notice !== said) {
      problems.push(`notice: ${notice ?? "none"}, not ${said ?? "none"}`);
    }
    said = null;
  };

  try {
    for (const s of steps) {
      await step(s);
      heard();
      if (problems.length > 0) return { problems: [...problems], reached };
    }
    // Nothing is delivered any more, so one that waits for that is stuck,
    // unless it is a move and its time has not run out.
    while ((ask !== null || mayWait()) && problems.length === 0) {
      await (ask === null ? runOut() : answer(false));
      heard();
    }
    // The server gets the rest.
    for (const w of writes.filter((one) => one.state === "waiting")) {
      w.meets(server);
      server = w.putOn(server);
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
    while (!idle || waiting().length > 0 || ask !== null) {
      for (const w of waiting()) {
        w.state = "delivered";
        w.out.resolve({ status: "delivered" });
      }
      await vi.advanceTimersByTimeAsync(REFRESH_WAIT_MS);
      await answer(false);
      await settled();
    }
    resetHistory();
    setOfflineGateway(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}
