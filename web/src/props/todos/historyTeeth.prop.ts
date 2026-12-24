// pattern: Imperative Shell
// The undo history property's teeth: wrong versions of the history's stacks,
// each of which the property must catch by the invariant it breaks.
import { vi } from "vitest";
import * as history from "../../outline/history";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runHistory, type Example } from "./historyRun";

captureFaultWarnings("todos undo history teeth");

const { dropEntry, recordEntry, restoreEntry, takeUndoOf } = { ...history };

/** Each loses or misplaces a change, which shows at the first press that
 * meets it, or as a replay that never began when that is a notice's Undo. */
const mutant = (arm: () => void): MutantCase => ({
  catches: ["undo", "redo", "order", "stuck"],
  arm, disarm: () => { vi.restoreAllMocks(); },
});

const MUTANTS: Record<string, MutantCase> = {
  "one put back goes on top": mutant(() => {
    vi.spyOn(history, "restoreEntry").mockImplementation(
      (state, entry, kind) => restoreEntry(state, entry, kind, () => false));
  }),
  "one that was not replayed is not put back": mutant(() => {
    vi.spyOn(history, "restoreEntry").mockImplementation((state) => state);
  }),
  "an outline's edit that was refused is not put back": mutant(() => {
    vi.spyOn(history, "restoreEntry").mockImplementation(
      (state, entry, kind, isAbove) => "replay" in entry
        ? restoreEntry(state, entry, kind, isAbove) : state);
  }),
  "one with nothing left stays": mutant(() => {
    vi.spyOn(history, "dropEntry").mockImplementation((state, entry) =>
      state.undo.includes(entry) || state.redo.includes(entry)
        ? state : dropEntry(state, entry));
  }),
  "a new change leaves what could be redone": mutant(() => {
    vi.spyOn(history, "recordEntry").mockImplementation((state, entry) =>
      ({ ...recordEntry(state, entry), redo: state.redo }));
  }),
  "the notice's Undo leaves its change to be undone again":
    mutant(() => {
      vi.spyOn(history, "takeUndoOf").mockImplementation((state, entry) => {
        const taken = takeUndoOf(state, entry);
        return taken && { ...taken, undo: state.undo };
      });
    }),
  "the notice's Undo cannot be redone": mutant(() => {
    vi.spyOn(history, "takeUndoOf").mockImplementation((state, entry) => {
      const taken = takeUndoOf(state, entry);
      return taken && { ...taken, redo: state.redo };
    });
  }),
};

expectMutantsCaught({
  suite: "todos undo history property", mutants: MUTANTS, arbs: [exampleArb],
  problems: async (_, example: Example) =>
    (await runHistory(example)).problems,
  numRuns: 20_000, limitMs: 15_000,
});
