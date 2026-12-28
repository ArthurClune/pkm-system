// pattern: Imperative Shell
// The undo property's teeth: wrong ways to read the page that a replay is
// made over, and to make it on a text that has changed. The property must
// catch each by the invariant it breaks.
import { vi } from "vitest";
import type { BlockOp } from "../../api/ops";
import * as hashing from "../../outline/baseTextHash";
import * as carrying from "../../outline/carryEdit";
import * as history from "../../outline/history";
import * as notices from "../../outline/notices";
import * as sessions from "../../outline/outlineSessions";
import * as owning from "../../outline/ownText";
import * as writing from "../../outline/ownWrites";
import { findNode } from "../../outline/tree";
import { QueueDisposedError, type WriteTicket } from "../../sync/opQueue";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runUndo, type Example } from "./undoRun";

captureFaultWarnings("undo teeth");

const { writesWaitingOn } = { ...sessions };
const { carryEdit } = { ...carrying };
const { noteOwnOps } = { ...owning };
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
/** A replay's deletes are hashed as `stamp` has it. */
const deleteMutant = (stamp: (op: BlockOp) => BlockOp): MutantCase =>
  historyMutant(() => {
    vi.spyOn(hashing, "stampOwnDeletes").mockImplementation(
      (_, __, ops) => ops.map(stamp));
  }, "copy");
/** What is this tab's own is noted as `note` has it. */
const ownMutant = (note: typeof noteOwnOps): MutantCase =>
  historyMutant(() => {
    vi.spyOn(owning, "noteOwnOps").mockImplementation(note);
  }, "copy");
const MADE = sessions.writesMadeOn([]);

const MUTANTS: Record<string, MutantCase> = {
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
  "one that the server refused counts as made": {
    catches: ["order", "text", "place", "base", "notice"],
    // As one whose fate the queue never heard does.
    arm: () => {
      Object.defineProperty(QueueDisposedError, Symbol.hasInstance,
                            { value: () => true, configurable: true });
    },
    disarm: () => {
      Reflect.deleteProperty(QueueDisposedError, Symbol.hasInstance);
    },
  },
  "a delete goes by what its block holds now": deleteMutant((op) => op),
  "a delete carries no hash": deleteMutant((op) => (op.op === "delete"
    ? { op: "delete", uid: op.uid } : op)),
  "this tab's later edits of a block are taken for another's": ownMutant(
    (own, ops, recorded) => {
      if (ops.every((op) => op.op !== "update_text")) {
        noteOwnOps(own, ops, recorded);
      }
    }),
  "a text made on another device's is taken for this tab's": ownMutant(
    (own, ops, recorded) => noteOwnOps(own, ops.map((op) => (
      op.op === "update_text" ? { ...op, base_text_hash: undefined } : op)),
    recorded)),
  "blocks that an undo put back are taken for this tab's": ownMutant(
    (own, ops) => noteOwnOps(own, ops,
                             ops.some((op) => op.op === "create") ? null
                               : ops)),
  "words that an undo put back are taken for this tab's": ownMutant(
    (own, ops, recorded) => noteOwnOps(own, ops,
      recorded?.some((op) => op.op === "update_text") ? null : recorded)),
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
  "a notice's Undo is taken for an edit": historyMutant(() => {
    vi.spyOn(writing, "runNoticeUndo").mockImplementation(({ run }) => run());
  }, "copy"),
  "a delete knows only the block itself when that is not on the page":
    historyMutant(() => {
      vi.spyOn(owning, "knownSubtree").mockImplementation(
        (_, root) => [[root, null]]);
    }, "copy"),
  "a redo goes by what the block was first made with": historyMutant(() => {
    vi.spyOn(owning, "forRedo").mockImplementation(
      (block) => block.made ?? block.restored!);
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
