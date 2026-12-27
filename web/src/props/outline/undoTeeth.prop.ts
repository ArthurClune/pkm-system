// pattern: Imperative Shell
// The undo property's teeth: wrong ways to read the page that a replay is
// made over, and to make it on a text that has changed. The property must
// catch each by the invariant it breaks.
import { vi } from "vitest";
import * as carrying from "../../outline/carryEdit";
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
const carryMutant = (carry: (to: string, live: string) => string):
MutantCase => ({
  catches: ["text"],
  arm: () => {
    vi.spyOn(carrying, "carryEdit").mockImplementation((from, to, live) =>
      (live === from ? carryEdit(from, to, live)
        : { text: carry(to, live), at: (o) => o }));
  },
  disarm: () => { vi.restoreAllMocks(); },
});

const MUTANTS: Record<string, MutantCase> = {
  "a replay puts the whole recorded text back": carryMutant((to) => to),
  "a replay lets a text be that changed since": carryMutant((_, live) => live),
  "the server's page is taken without the writes it lacks":
    mutant((all) => all.map(notPut), "base"),
  "the server is asked as though nothing were waiting":
    mutant(() => [], "base"),
  "only the newest write goes on the server's page": mutant((all) =>
    all.map((w, i) => (i === all.length - 1 ? w : notPut(w))), "base"),
  "a refused write goes on it too": mutant(withTicket(() => (
    { delivered: new Promise(() => undefined) })), "base"),
  "the replica is trusted with a write it could not store":
    mutant(withTicket(() => (
      { settled: Promise.resolve({ status: "persisted", pending: 1 }) })),
    "base"),
  "a replay waits for the writes to be delivered":
    mutant(withTicket(({ settled, delivered }) => (
      { settled: delivered.then(() => settled) })), "stuck"),
};

expectMutantsCaught({
  suite: "undo property", mutants: MUTANTS, arbs: [exampleArb],
  problems: async (_, example: Example) => (await runUndo(example)).problems,
  numRuns: 3_000, limitMs: 30_000,
});
