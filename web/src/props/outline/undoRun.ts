// pattern: Imperative Shell
// The undo property for a page that no outline shows: edits made in it are
// undone and redone while this tab's own writes to it are waiting, delivered
// or refused, through the real undo manager and the read it makes. The model
// has a block's text as separate words, each write as the word it sets, and
// no hashes: it says what text each replay must be made over.
import * as fc from "fast-check";
import { vi } from "vitest";
import type { BlockOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { setOfflineGateway } from "../../api/offlineGateway";
import { planCommand } from "../../outline/command";
import { trackActiveOutlineWrite } from "../../outline/outlineSessions";
import { historyIdle, performRedo, performUndo, recordHistory,
         resetHistory } from "../../outline/undoManager";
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
    t: fc.constant("edit" as const), ...at, stored: fc.boolean() }) },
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
  readonly block: number;
  readonly words: readonly string[];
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

/** An edit as the model has it: what it made of one word of a block. */
interface Edit {
  readonly block: number;
  readonly word: number;
  readonly from: string;
  readonly to: string;
  /** The block's words when it was made. */
  readonly beside: readonly string[];
}

const withWrites = (page: Page, writes: readonly Write[]): Page =>
  writes.reduce((p, w) => withText(p, w.block, w.words), page);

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

  /** Until the replays pressed are sent, or wait for the server. */
  const settled = async () => {
    for (let i = 0; i < 1000; i++) {
      if (i > 30 && (pressed.length === 0 || ask !== null)) return;
      await Promise.resolve();
    }
  };

  const waiting = () => writes.filter((w) => w.state === "waiting");
  /** The page as this tab knows it. */
  const mine = () => withWrites(server, waiting());

  const send = (n: number, words: readonly string[], stored: boolean,
                ops: readonly BlockOp[]): WriteTicket => {
    const out = defer<DeliveryOutcome>();
    writes.push({ block: n, words, stored, out, state: "waiting" });
    const ticket: WriteTicket = {
      id: ticketIdOf(`undo-prop-${ticketNo++}`), scope: ["page", PAGE],
      settled: Promise.resolve(stored ? { status: "persisted", pending: 1 }
        : { status: "failed", error: "no" }),
      delivered: out.promise,
    };
    trackActiveOutlineWrite(ticket, ops);
    return ticket;
  };

  const sync = makeSync();
  sync.enqueue = (ops) => {
    const next = pressed.shift();
    const op = ops[0];
    if (next === undefined || ops.length !== 1 || op.op !== "update_text") {
      problems.push(`order: sent ${JSON.stringify(ops)}, not asked for`);
      return send(0, server[0], true, []);
    }
    const { edit, kind } = next;
    if (op.uid !== uid(edit.block)) {
      problems.push(`order: sent to ${op.uid}, not ${uid(edit.block)}`);
    }
    // The replica answers at once, so with what this tab knows now.
    const over = (read ?? mine())[edit.block];
    const [was, goal] = kind === "undo" ? [edit.to, edit.from]
      : [edit.from, edit.to];
    const now = over[edit.word];
    if (now !== was && now !== goal) {
      // The contract has no row for it, so only its hash is judged.
      reached.add("the word changed again since");
    } else {
      const want = written(
        over.map((word, i) => (i === edit.word ? goal : word)));
      if (op.text !== want) {
        problems.push(`text: ${kind} sent "${op.text}", not "${want}"`);
      }
      if (now === goal) reached.add("the word is as it was already");
      if (over.some((word, i) => i !== edit.word && word !== edit.beside[i])) {
        reached.add(`${kind} beside another change`);
      }
    }
    if (op.base_text_hash !== sha256Hex(written(over))) {
      problems.push(`base: "${op.text}" was not made over "${written(over)}"`);
    }
    read = null;
    // What the model goes on with is what was sent.
    return send(edit.block, wordsOf(op.text), true, ops);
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
                  && w.block === pressed[0]?.edit.block)) {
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

  const set = (n: number, w: number, on: Page) =>
    on[n].map((word, i) => (i === w ? `n${made}` : word));

  const step = async (s: Step) => {
    switch (s.t) {
      case "edit": case "write": {
        made += 1;
        const page = mine();
        const to = set(s.block, s.word, page);
        const plan = planCommand(
          blocksOf(page), null, (blocks) => ({
            blocks, focus: null,
            ops: [{ op: "update_text", uid: uid(s.block), text: written(to) }],
          }), PAGE, null, []);
        send(s.block, to, s.stored, plan.wireOps);
        if (s.t === "write") break;
        recordHistory(plan.entry!);
        stacks.undo.push({ block: s.block, word: s.word, beside: to,
                           from: page[s.block][s.word], to: to[s.word] });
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
        server = withText(server, first.block, first.words);
        first.out.resolve({ status: "delivered" });
        break;
      }
      case "answer": await answer(); break;
    }
    await settled();
  };

  try {
    for (const s of steps) {
      await step(s);
      if (problems.length > 0) return { problems, reached };
    }
    // Nothing is delivered any more, so a replay that waits for that is stuck.
    while (ask !== null && problems.length === 0) await answer();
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
