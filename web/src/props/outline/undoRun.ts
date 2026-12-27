// pattern: Imperative Shell
// The undo property for a page that no outline shows: edits made in it are
// undone and redone while this tab's own writes to it are waiting, delivered
// or refused, through the real undo manager and the read it makes. The model
// has a block's text as separate words, each write as the word it sets, and
// no hashes: it says what each replay must be made over, what it makes of that,
// and which find their words changed again and do nothing.
import * as fc from "fast-check";
import { vi } from "vitest";
import type { BlockOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { setOfflineGateway } from "../../api/offlineGateway";
import { planCommand } from "../../outline/command";
import { trackActiveOutlineWrite } from "../../outline/outlineSessions";
import { historyIdle, performRedo, performUndo, recordHistory,
         registerOutlineHistory, resetHistory } from "../../outline/undoManager";
import { sha256Hex } from "../../replica/sha256";
import type { DeliveryOutcome, WriteTicket } from "../../sync/opQueue";
import { block, defer, jsonResponse, makeSync,
         pagePayload } from "../../test-helpers";
import { canonicalTitleOf, orderIdxOf, ticketIdOf,
         uidOf } from "../../test-mint";

type Kind = "undo" | "redo";

export type Step =
  /** An edit in the page's outline, made before the page was left. */
  | { readonly t: "edit"; readonly block: number; readonly word: number;
      /** Another word that the same step changes. */
      readonly with: { readonly block: number; readonly word: number } | null;
      readonly stored: boolean }
  /** A write of this tab's from elsewhere, which history does not have. */
  | { readonly t: "write"; readonly block: number; readonly word: number;
      readonly stored: boolean }
  /** Another device's write. */
  | { readonly t: "other"; readonly block: number; readonly word: number }
  | { readonly t: Kind }
  /** The server takes the first waiting write, or refuses it. */
  | { readonly t: "deliver" }
  | { readonly t: "refuse" }
  /** The page read that is out is answered. */
  | { readonly t: "answer" };

export interface Example {
  readonly replica: boolean;
  readonly steps: readonly Step[];
}

const PAGE = canonicalTitleOf("Undo Property");
const BLOCKS = 2;
const WORDS = 3;

const at = {
  block: fc.nat({ max: BLOCKS - 1 }), word: fc.nat({ max: WORDS - 1 }) };
const only = <T extends Step["t"]>(t: T) => fc.constant({ t } as const);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    t: fc.constant("edit" as const), ...at, stored: fc.boolean(),
    with: fc.option(fc.record(at), { freq: 2 }) }) },
  { weight: 4, arbitrary: fc.record({
    t: fc.constant("write" as const), ...at, stored: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("other" as const), ...at }) },
  { weight: 6, arbitrary: only("undo") },
  { weight: 3, arbitrary: only("redo") },
  { weight: 3, arbitrary: only("deliver") },
  { weight: 1, arbitrary: only("refuse") },
  { weight: 6, arbitrary: only("answer") },
);
export const exampleArb: fc.Arbitrary<Example> = fc.record({
  replica: fc.boolean(),
  steps: fc.array(stepArb, { maxLength: 24, size: "max" }),
});

/** Every block's text, as its words. */
type Page = readonly (readonly string[])[];

const written = (words: readonly string[]): string => words.join(" ");
const wordsOf = (text: string): string[] => text.split(" ");
const uid = (n: number) => uidOf(`tuid-${n}`);

const withText = (page: Page, n: number, words: readonly string[]): Page =>
  page.map((was, i) => (i === n ? words : was));

const blocksOf = (page: Page): BlockNode[] => page.map((words, i) =>
  block(`tuid-${i}`, written(words), { order_idx: orderIdxOf(i) }));

interface Write {
  /** The page's texts as it sets them, the others null. */
  readonly sets: readonly (readonly string[] | null)[];
  readonly stored: boolean;
  readonly out: ReturnType<typeof defer<DeliveryOutcome>>;
  state: "waiting" | "delivered" | "refused";
}

/** A read of the page that the server has not answered. */
interface Ask {
  readonly page: Page;
  readonly waiting: readonly Write[];
  readonly release: () => void;
}

/** What an edit made of one word. */
interface Part {
  readonly block: number;
  readonly word: number;
  readonly from: string;
  readonly to: string;
}

/** An edit as the model has it. */
interface Edit {
  readonly parts: readonly Part[];
  /** The page it left. */
  readonly page: Page;
  /** Whether it is made now, by what was sent. */
  made: boolean;
}

const withWrites = (page: Page, writes: readonly Write[]): Page =>
  writes.reduce<Page>((p, w) => p.map((was, i) => w.sets[i] ?? was), page);

/** `page` with the edit undone or made again; null when a word of it is
 * neither as the one leaves it nor as the other does. */
function replayed(page: Page, edit: Edit, kind: Kind): Page | null {
  let next = page;
  for (const { block: n, word, from, to } of edit.parts) {
    const [was, goal] = kind === "undo" ? [to, from] : [from, to];
    if (next[n][word] !== was && next[n][word] !== goal) return null;
    next = withText(next, n, next[n].map((w, i) => (i === word ? goal : w)));
  }
  return next;
}

let ticketNo = 0;

export async function runUndo(
  { replica, steps }: Example,
): Promise<{ problems: string[]; reached: Set<string> }> {
  const problems: string[] = [];
  const reached = new Set<string>();
  let server: Page = Array.from({ length: BLOCKS }, (_, b) =>
    Array.from({ length: WORDS }, (_, w) => `b${b}w${w}`));
  const writes: Write[] = [];
  let ask: Ask | null = null;
  /** What the replay to be sent must be made over. */
  let read: Page | null = null;
  const stacks: Record<Kind, Edit[]> = { undo: [], redo: [] };
  /** Pressed and not sent, in order. */
  const pressed: { edit: Edit; kind: Kind }[] = [];
  let made = 0;
  /** The notice that is up for the next outline of the page. */
  let said: string | null = null;

  /** Until the replays pressed are over, or wait for the server. */
  const settled = async () => {
    let idle = false;
    void historyIdle().then(() => { idle = true; });
    for (let i = 0; i < 2000; i++) {
      if (i > 30 && (idle || ask !== null)) break;
      await Promise.resolve();
    }
    pass();
  };

  const waiting = () => writes.filter((w) => w.state === "waiting");
  /** The page as this tab knows it. */
  const mine = () => withWrites(server, waiting());

  const send = (to: Page, from: Page, stored: boolean,
                ops: readonly BlockOp[]): WriteTicket => {
    const out = defer<DeliveryOutcome>();
    writes.push({ sets: to.map((words, i) => (words === from[i] ? null : words)),
                  stored, out, state: "waiting" });
    const ticket: WriteTicket = {
      id: ticketIdOf(`undo-prop-${ticketNo++}`), scope: ["page", PAGE],
      settled: Promise.resolve(stored ? { status: "persisted", pending: 1 }
        : { status: "failed", error: "no" }),
      delivered: out.promise,
    };
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };

  /** What the first replay out is made over, null while it is not read. The
   * replica answers at once, so with what this tab knows now. */
  const over = (): Page | null => read
    ?? (replica && ask === null && waiting().length > 0
        && waiting().every((w) => w.stored) ? mine() : null);

  /** Passes the replays at the head that come to nothing. */
  const pass = () => {
    for (;;) {
      const [first] = pressed;
      if (!first) return;
      const { edit, kind } = first;
      if (edit.made === (kind === "redo")) {
        reached.add("nothing to reverse");
        pressed.shift();
        continue;
      }
      const page = over();
      if (page === null || replayed(page, edit, kind) !== null) return;
      reached.add(`the ${kind} of a word changed again since`);
      if (edit.parts.some((p) => page[p.block][p.word]
                          === (kind === "undo" ? p.to : p.from))) {
        reached.add("a step with only one of its words changed again");
      }
      if (pressed.length > 1) reached.add("another pressed after one");
      said = `Nothing to ${kind}: it has changed since.`;
      for (const stack of [stacks.undo, stacks.redo]) {
        if (stack.includes(edit)) stack.splice(stack.indexOf(edit), 1);
      }
      pressed.shift();
      read = null;
    }
  };

  const sync = makeSync();
  sync.enqueue = (ops) => {
    pass();
    const page = over();
    const next = pressed.shift();
    read = null;
    if (next === undefined || page === null) {
      problems.push(`order: sent ${JSON.stringify(ops)}, not asked for`);
      return send(server, server, true, []);
    }
    const { edit, kind } = next;
    let now = page;
    for (const op of ops) {
      const n = page.findIndex((_, i) => op.op === "update_text"
                               && op.uid === uid(i));
      if (op.op !== "update_text" || n < 0) {
        problems.push(`order: sent a ${op.op}`);
        continue;
      }
      if (op.base_text_hash !== sha256Hex(written(now[n]))) {
        problems.push(
          `base: "${op.text}" was not made over "${written(now[n])}"`);
      }
      now = withText(now, n, wordsOf(op.text));
    }
    const want = replayed(page, edit, kind) ?? page;
    const texts = (p: Page) => p.map(written).join(" / ");
    if (texts(now) !== texts(want)) {
      problems.push(`text: ${kind} left "${texts(now)}", not "${texts(want)}"`);
    }
    if (want.some((words, n) => edit.parts.some((p) => p.block === n)
        && words.some((word, w) => word !== edit.page[n][w]
          && !edit.parts.some((p) => p.block === n && p.word === w)))) {
      reached.add(`${kind} beside another change`);
    }
    if (texts(want) === texts(page)) {
      reached.add("the words are as they were already");
    }
    edit.made = kind === "redo";
    // What the model goes on with is what was sent.
    return send(now, page, true, ops);
  };

  resetHistory();
  setOfflineGateway(replica ? {
    offline: () => false,
    handle: () => {
      reached.add("the replica answers");
      const page = withWrites(server, waiting().filter((w) => w.stored));
      return Promise.resolve(
        { handled: true, body: pagePayload(PAGE, blocksOf(page)) });
    },
  } : null);
  vi.stubGlobal("fetch", () => new Promise((resolve) => {
    const page = server;
    ask = { page, waiting: waiting(), release: () => {
      resolve(jsonResponse(pagePayload(PAGE, blocksOf(page))));
    } };
  }));

  const answer = async () => {
    if (ask === null) return;
    const { page, waiting: known, release } = ask;
    ask = null;
    const kept = known.filter((w) => w.state !== "refused");
    if (kept.length < known.length) {
      reached.add("a write refused while the page is read");
    }
    if (kept.some((w) => w.state === "delivered")) {
      reached.add("a write delivered while the page is read");
    }
    if (kept.some((w) => w.state === "waiting"
                  && pressed[0]?.edit.parts.some((p) => w.sets[p.block]))) {
      reached.add("made over a waiting write the server lacks");
    }
    if (waiting().some((w) => !known.includes(w))) {
      reached.add("a write made while the page is read");
      // It will ask again.
      release();
      await settled();
      return;
    }
    read = withWrites(page, kept);
    release();
    await settled();
  };

  // No word is ever in two places: where one is, a text alone does not tell
  // which was changed (carryEdit.props.test.ts has those).
  const set = (n: number, w: number, on: Page) =>
    on[n].map((word, i) => (i === w ? `n${made}w${w}` : word));

  const step = async (s: Step) => {
    switch (s.t) {
      case "edit": case "write": {
        made += 1;
        const page = mine();
        const also = s.t === "edit" && s.with
          && (s.with.block !== s.block || s.with.word !== s.word)
          ? [s.with] : [];
        let next = page;
        const parts: Part[] = [];
        const ops: BlockOp[] = [];
        for (const { block: n, word } of [s, ...also]) {
          const words = set(n, word, next);
          parts.push({ block: n, word, from: page[n][word], to: words[word] });
          next = withText(next, n, words);
          ops.push({ op: "update_text", uid: uid(n), text: written(words) });
        }
        const plan = planCommand(blocksOf(page), null,
          (blocks) => ({ blocks, focus: null, ops }), PAGE, null, []);
        send(next, page, s.stored, plan.wireOps);
        if (s.t === "write") break;
        recordHistory(plan.entry!);
        stacks.undo.push({ parts, page: next, made: true });
        stacks.redo = [];
        break;
      }
      case "other":
        made += 1;
        server = withText(server, s.block, set(s.block, s.word, server));
        reached.add("another device's write");
        break;
      case "undo": case "redo": {
        const edit = stacks[s.t].pop();
        if (edit) {
          if (pressed.length > 0) reached.add("pressed while a replay is out");
          stacks[s.t === "undo" ? "redo" : "undo"].push(edit);
          pressed.push({ edit, kind: s.t });
        }
        const did = s.t === "undo" ? performUndo(sync) : performRedo(sync);
        if (did !== (edit !== undefined)) {
          problems.push(`order: ${s.t} ${did ? "took an edit" : "found none"}`);
        }
        break;
      }
      case "deliver": case "refuse": {
        const [first] = waiting();
        if (!first) break;
        if (s.t === "refuse") {
          first.state = "refused";
          first.out.resolve({ status: "failed", error: "no" });
          break;
        }
        first.state = "delivered";
        server = withWrites(server, [first]);
        first.out.resolve({ status: "delivered" });
        break;
      }
      case "answer": await answer(); break;
    }
    await settled();
  };

  /** What an outline of the page would say if it were opened now. */
  const heard = () => {
    let notice: string | null = null;
    registerOutlineHistory(PAGE, {
      flushPending: () => true, applyFocus: () => undefined,
      showNotice: (text) => { notice = text; },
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
      if (problems.length > 0) return { problems, reached };
    }
    // Nothing is delivered any more, so a replay that waits for that is stuck.
    while (ask !== null && problems.length === 0) {
      await answer();
      heard();
    }
    if (pressed.length > 0 && problems.length === 0) {
      problems.push(`stuck: ${pressed.length} replays were never sent`);
    }
    return { problems, reached };
  } finally {
    // A write left waiting would be on the next example's page, and a replay
    // that ends now makes one more.
    while (waiting().length > 0 || ask !== null) {
      for (const w of waiting()) {
        w.state = "delivered";
        w.out.resolve({ status: "delivered" });
      }
      await settled();
      await answer();
    }
    await historyIdle();
    resetHistory();
    setOfflineGateway(null);
    vi.unstubAllGlobals();
  }
}
