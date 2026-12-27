// pattern: Imperative Shell
// The undo property's teeth: wrong ways to read the page that a replay is
// made over, and to make it on a text that has changed. The property must
// catch each by the invariant it breaks.
import { vi } from "vitest";
import * as carrying from "../../outline/carryEdit";
import * as history from "../../outline/history";
import * as notices from "../../outline/notices";
import * as sessions from "../../outline/outlineSessions";
import type { WriteTicket } from "../../sync/opQueue";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runUndo, type Example } from "./undoRun";

captureFaultWarnings("undo teeth");

const { writesWaitingOn } = { ...sessions };
const { carryEdit } = { ...carrying };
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
  carry: (from: string, to: string, live: string) => string,
  ...catches: string[]
): MutantCase => ({
  catches,
  arm: () => {
    vi.spyOn(carrying, "carryEdit").mockImplementation((from, to, live) =>
      (live === from ? carryEdit(from, to, live)
        : { text: carry(from, to, live), at: (o) => o }));
  },
  disarm: () => { vi.restoreAllMocks(); },
});
const historyMutant = (arm: () => void, ...catches: string[]): MutantCase =>
  ({ catches, arm, disarm: () => { vi.restoreAllMocks(); } });

/** What a page that is not the right one can also lead to: words that seem to
 * be changed again and are not, or the other way round, and a block put in
 * front of the wrong one. */
const MISREAD = ["order", "notice", "place"];

/** The words of `live` that are at their old place and as the edit was made
 * on, changed: what knows nothing of words put in or taken out. */
const byPlace = (from: string, to: string, live: string): string => {
  const [old, own] = [from, to].map((text) => text.split(" "));
  return live.split(" ").map((word, i) =>
    (word === old[i] && own[i] !== undefined ? own[i] : word)).join(" ");
};
const MADE = sessions.writesMadeOn([]);

const MUTANTS: Record<string, MutantCase> = {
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
  }, "order", "notice", "base", "text", "stuck"),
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
    const texts = all.filter((w) => w.ops.every((op) => op.op !== "move"));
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
