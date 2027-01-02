// pattern: Imperative Shell
// The undo property's teeth: wrong ways to read the page that a replay is
// made over, and to make it on a text that has changed. The property must
// catch each by the invariant it breaks.
import { vi } from "vitest";
import type { BlockOp, DeleteOp } from "../../api/ops";
import type { BlockNode } from "../../api/payloads";
import { nodeSubtreePairs } from "../../outline/baseTextHash";
import * as carrying from "../../outline/carryEdit";
import * as planning from "../../outline/command";
import * as history from "../../outline/history";
import * as known from "../../outline/knownPages";
import * as notices from "../../outline/notices";
import * as sessions from "../../outline/outlineSessions";
import * as showing from "../../outline/queueAndShow";
import { findNode } from "../../outline/tree";
import { isOutlineMounted } from "../../outline/undoManager";
import { subtreeHash } from "../../replica/subtreeHash";
import { QueueDisposedError, type WriteTicket } from "../../sync/opQueue";
import { BlockAuthors, type Subtree } from "../../test-authors";
import { canonicalTitleOf } from "../../test-mint";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, REFUSED_PLACES, runUndo, type Example } from "./undoRun";

captureFaultWarnings("undo teeth");

const { peekOutlineSession, writesWaitingOn } = { ...sessions };
const { queueAndShow } = { ...showing };
const { titleSince, opsSince } = { ...known };
const { carryEdit } = { ...carrying };
const { planReplay } = { ...planning };
// Called on the record that the mutant is given.
const take = Reflect.get(BlockAuthors.prototype, "take") as BlockAuthors["take"];
const { replayedEntry, resolveAnchors } = { ...history };
type Waiting = sessions.WaitingWrite;

/** The replays go by what `see` makes of the writes that are waiting. */
const mutant = (see: (waiting: Waiting[]) => Waiting[],
                ...catches: string[]): MutantCase => ({
  catches,
  arm: () => {
    vi.spyOn(sessions, "writesWaitingOn").mockImplementation(
      (titles) => see(writesWaitingOn(titles)));
  },
  disarm: () => { vi.restoreAllMocks(); },
});
/** The tickets with this of them changed. They stay the same objects: a new
 * one would be a new write each time, and the page read for ever. */
const withTicket = (change: (t: WriteTicket) => Partial<WriteTicket>) =>
  (all: Waiting[]) => all.map((w) => (
    { ...w, ticket: Object.assign(w.ticket, change(w.ticket)) }));
const notPut = (w: Waiting): Waiting =>
  ({ ...w, putOn: (_, blocks) => blocks });

/** The edit is made as `carry` does, once something else changed. */
const carryMutant = (
  carry: (from: string, to: string, live: string) => string | null,
  ...catches: string[]
): MutantCase => ({
  catches,
  arm: () => {
    vi.spyOn(carrying, "carryEdit").mockImplementation((from, to, live) => {
      if (live === from) return carryEdit(from, to, live);
      const text = carry(from, to, live);
      return text === null ? null : { text, at: (o) => o };
    });
  },
  disarm: () => { vi.restoreAllMocks(); },
});
const historyMutant = (arm: () => void, ...catches: string[]): MutantCase =>
  ({ catches, arm, disarm: () => { vi.restoreAllMocks(); } });

/** A refused write for which `isMade` holds counts as made, as one whose fate
 * the queue never heard does. */
const refusedMutant = (isMade: (error: unknown) => boolean,
                       ...catches: string[]): MutantCase => ({
  catches,
  arm: () => {
    Object.defineProperty(QueueDisposedError, Symbol.hasInstance,
                          { value: isMade, configurable: true });
  },
  disarm: () => {
    Reflect.deleteProperty(QueueDisposedError, Symbol.hasInstance);
  },
});

/** A replay does not find the session of a page whose outline is open, or has
 * just been left. */
const unseenMutant = (isOpen: boolean): MutantCase => historyMutant(() => {
  vi.spyOn(sessions, "peekOutlineSession").mockImplementation((title) =>
    (isOutlineMounted(canonicalTitleOf(title)) === isOpen ? null
      : peekOutlineSession(title)));
}, "shown", "order", "base", "early");

/** What a page that is not the right one can also lead to: words that seem to
 * be changed again and are not, or the other way round, a block put in front
 * of the wrong one, and one put back as it was not. */
const MISREAD = ["order", "notice", "place", "copy", "block"];

/** The words of `live` that are at their old place and as the edit was made
 * on, changed: what knows nothing of words put in or taken out. */
const byPlace = (from: string, to: string, live: string): string => {
  const [old, own] = [from, to].map((text) => text.split(" "));
  return live.split(" ").map((word, i) =>
    (word === old[i] && own[i] !== undefined ? own[i] : word)).join(" ");
};
/** Whether a word beside one that the edit changed is not there any more. */
function besideChanged(from: string, to: string, live: string): boolean {
  const [old, own, now] = [from, to, live].map((text) => text.split(" "));
  return old.some((word, i) => !own.includes(word)
    && [old[i - 1], old[i + 1]].some((next) =>
      next !== undefined && !now.includes(next)));
}
/** A replay's deletes are sent as `ask` has it. */
const deleteMutant = (
  ask: (op: DeleteOp, live: BlockNode[] | null) => DeleteOp,
): MutantCase => historyMutant(() => {
  vi.spyOn(planning, "planReplay").mockImplementation((live, entry, kind) => {
    const plan = planReplay(live, entry, kind);
    return { ...plan, wireOps: plan.wireOps.map((op) =>
      (op.op === "delete" ? ask(op, live) : op)) };
  });
}, "copy");
/** The server notes who wrote what, or judges a delete, by what `see` makes of
 * the block before the op. */
const serverMutant = (
  see: (op: BlockOp, before: Subtree, after: Subtree) => Subtree,
): MutantCase => historyMutant(() => {
  vi.spyOn(BlockAuthors.prototype, "take").mockImplementation(
    function mutated(this: BlockAuthors, op, by, before, after) {
      return take.call(this, op, by, see(op, before, after), after);
    });
}, "copy");
const MADE = sessions.writesMadeOn([]);

const MUTANTS: Record<string, MutantCase> = {
  "a page keeps the title it had": historyMutant(() => {
    vi.spyOn(known, "titleSince").mockImplementation((title) => title);
  }, "title", "notice"),
  "a step's blocks keep the title they were made under": historyMutant(() => {
    vi.spyOn(known, "opsSince").mockImplementation((ops) => ops);
  }, "title"),
  "a page's first rename is the only one followed": historyMutant(() => {
    vi.spyOn(known, "titleSince").mockImplementation((title, since) =>
      (since > 0 ? title : titleSince(title, since)));
    vi.spyOn(known, "opsSince").mockImplementation((ops, since) =>
      (since > 0 ? ops : opsSince(ops, since)));
  }, "title", "notice"),
  "the reverse of a replay is as it was recorded": historyMutant(() => {
    vi.spyOn(history, "replayedEntry").mockImplementation((entry) => entry);
  }, "text", "order", "block"),
  "and is when the page lacks one of the step's blocks": historyMutant(() => {
    vi.spyOn(history, "replayedEntry").mockImplementation(
      (entry, kind, live, resolved) => (resolved.some((op) =>
        op.op === "update_text" && findNode(live, op.uid) === null)
        ? entry : replayedEntry(entry, kind, live, resolved)));
  }, "text", "order"),
  "words are left when the one beside them changed": carryMutant(
    (from, to, live) => (besideChanged(from, to, live) ? null
      : carryEdit(from, to, live)?.text ?? null), "order"),
  "one that the server refused counts as made": refusedMutant(
    () => true, "order", "text", "place", "base", "notice"),
  "one that makes or deletes a block counts as made when it is refused":
    refusedMutant((error) => error === REFUSED_PLACES, "order", "block"),
  "a replay is not shown in the open outline": historyMutant(() => {
    vi.spyOn(showing, "queueAndShow").mockImplementation((sync, ops, titles) =>
      // Only the replays are sent by a whole sync.
      ("status" in sync ? sync.enqueue(ops, ["page", ...titles])
        : queueAndShow(sync, ops, titles)));
  }, "shown"),
  "an open outline counts as not there": unseenMutant(true),
  "a page that its outline has just left counts as not there":
    unseenMutant(false),
  "a delete goes by what its block holds now": deleteMutant((op, live) => {
    const node = live && findNode(live, op.uid);
    return { op: "delete", uid: op.uid, ...(node ? {
      base_subtree_hash: subtreeHash(nodeSubtreePairs(node)) } : {}) };
  }),
  "a delete asks for no copy": deleteMutant(
    ({ uid }) => ({ op: "delete", uid })),
  "an undo asks who put the block back": deleteMutant(
    (op) => ({ ...op, copy_unless: "placed_here" })),
  "a redo asks who made the block": deleteMutant(
    (op) => ({ ...op, copy_unless: "made_here" })),
  "a block that a redo finds there is taken to be put back by it": serverMutant(
    (op, before) => (op.op === "create" ? [] : before)),
  "a write leaves the block to who made it": serverMutant(
    (op, before, after) => (op.op === "update_text" ? after : before)),
  "a word put back here counts as the other device's": historyMutant(() => {
    const others = new WeakMap<BlockAuthors, Set<string>>();
    vi.spyOn(BlockAuthors.prototype, "take").mockImplementation(
      function mutated(this: BlockAuthors, op, by, before, after) {
        const texts = others.get(this) ?? new Set<string>();
        others.set(this, texts);
        const keeps = take.call(this, op, by, before, after);
        if (op.op !== "update_text" || after.length === 0) return keeps;
        const text = after[0][1];
        if (this.of(op.uid).placed_by !== by) texts.add(text);
        else if (texts.has(text)) this.copiedIn(op.uid);
        return keeps;
      });
  }, "copy"),
  "a delete asks about the block alone, not those under it": serverMutant(
    (op, before) => (op.op === "delete" ? before.slice(0, 1) : before)),
  "a text goes to a block that is not on the page without a hash":
    historyMutant(() => {
      vi.spyOn(history, "resolveAnchors").mockImplementation(
        (live, title, batch, anchors) => {
          const made = resolveAnchors(live, title, batch, anchors);
          return made && live && { ...made, ops: made.ops.map((op) =>
            (op.op === "update_text" && !findNode(live, op.uid)
              ? { op: op.op, uid: op.uid, text: op.text } : op)) };
        });
    }, "copy"),
  "a word is told by its place in the text":
    carryMutant(byPlace, "text", "order"),
  "a move goes on the server's page without waiting for it": mutant(
    (all) => all.map((w) => ({ ...w, ops: [] })), "early", "place"),
  "a move that is delivered while the page is read goes on it": mutant(
    withTicket(({ delivered }) => ({
      delivered: delivered.then((o) => o.status === "failed" ? o
        : new Promise(() => undefined)) })), "stuck", "base", ...MISREAD),
  "a write made and delivered while the page is read is missed": {
    catches: ["base", ...MISREAD],
    arm: () => { vi.spyOn(sessions, "writesMadeOn").mockReturnValue(MADE); },
    disarm: () => { vi.restoreAllMocks(); },
  },
  "a replay puts the whole recorded text back":
    carryMutant((_, to) => to, "text", "order"),
  "a replay lets a text be that changed since":
    carryMutant((_, __, live) => live, "text", "order"),
  "an undo wins over words that were changed again since": carryMutant(
    (from, to, live) => carryEdit(from, to, live)?.text ?? to, "text"),
  "a step is made but for the words that were changed again": carryMutant(
    (from, to, live) => carryEdit(from, to, live)?.text ?? live, "text"),
  "one with nothing left stays in the history": historyMutant(() => {
    vi.spyOn(history, "dropEntry").mockImplementation((state) => state);
  }, "order", "notice", "base", "text", "stuck", "block", "copy"),
  "one with nothing left says nothing": historyMutant(() => {
    vi.spyOn(notices, "nothingTo").mockImplementation(() => "");
  }, "notice"),
  "the server's page is taken without the writes it lacks":
    mutant((all) => all.map(notPut), "base", ...MISREAD),
  "the server is asked as though nothing were waiting":
    mutant(() => [], "base", "early", ...MISREAD),
  "only the newest write goes on the server's page": mutant((all) =>
    all.map((w, i) => (i === all.length - 1 ? w : notPut(w))), "base", ...MISREAD),
  "a refused write goes on it too": mutant((all) => {
    const texts = all.filter((w) =>
      w.ops.every((op) => op.op === "update_text"));
    withTicket(() => ({ delivered: new Promise(() => undefined) }))(texts);
    return all;
  }, "base", ...MISREAD),
  "the replica is trusted with a write it could not store":
    mutant(withTicket(() => (
      { settled: Promise.resolve({ status: "persisted", pending: 1 }) })),
    "base", ...MISREAD),
  "a replay waits for the writes to be delivered":
    mutant(withTicket(({ settled, delivered }) => (
      { settled: delivered.then(() => settled) })), "stuck", ...MISREAD),
};

expectMutantsCaught({
  suite: "undo property", mutants: MUTANTS, arbs: [exampleArb],
  problems: async (_, example: Example) => (await runUndo(example)).problems,
  numRuns: 20_000, limitMs: 30_000,
});
