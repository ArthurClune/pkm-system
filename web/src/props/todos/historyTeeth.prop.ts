// pattern: Imperative Shell
// The undo history property's teeth: wrong versions of the history's stacks
// and of what a list's change does to a topic, each of which the property
// must catch by the invariant it breaks.
import { vi } from "vitest";
import { topicOf, withTopic } from "../../grammar/todoTopic";
import * as history from "../../outline/history";
import * as writes from "../../todos/todoWrites";
import { expectMutantsCaught, type MutantCase } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, runHistory, type Example } from "./historyRun";

captureFaultWarnings("todos undo history teeth");

const { dropEntry, recordEntry, restoreEntry, takeUndo,
        takeUndoOf } = { ...history };
const { planChange, planUndo } = { ...writes };

/** A change lost or misplaced shows at the first press that meets it, or as
 * a replay that never began when that is a notice's Undo. */
const MISPLACED = ["undo", "redo", "order", "stuck"];

const mutant = (arm: () => void): MutantCase => ({
  catches: MISPLACED,
  arm, disarm: () => { vi.restoreAllMocks(); },
});

/** The undo or redo of a topic in a todo edited since leaves it the topic of
 * what `topicFrom` picks. A redo pressed before that undo is over can hide
 * the wrong text, but not that the change is then lost or kept wrongly. */
const topicMutant = (
  topicFrom: (edit: writes.TodoEdit, live: string) => string,
): MutantCase => ({
  catches: ["text", ...MISPLACED],
  arm: () => {
    vi.spyOn(writes, "planUndo").mockImplementation((edit, live) => {
      if (live === null || live === edit.after
          || topicOf(edit.before) === topicOf(edit.after)) {
        return planUndo(edit, live);
      }
      const undone = planUndo(edit, live)?.after ?? live;
      const after = withTopic(undone, topicOf(topicFrom(edit, live)));
      return after === live ? null : { ...edit, before: live, after };
    });
  },
  disarm: () => { vi.restoreAllMocks(); },
});

const MUTANTS: Record<string, MutantCase> = {
  "an Undo leaves the topic of a todo edited since":
    topicMutant((_, live) => live),
  "an Undo puts a topic back over a newer one":
    topicMutant((edit) => edit.before),
  "a topic change that alters nothing is made": {
    catches: ["change"],
    arm: () => {
      vi.spyOn(writes, "planChange").mockImplementation(
        (uid, title, live, change) => planChange(uid, title, live, change)
          ?? (change.kind === "topic"
            ? { uid, title, before: live, after: live } : null));
    },
    disarm: () => { vi.restoreAllMocks(); },
  },
  "one put back goes on top": mutant(() => {
    vi.spyOn(history, "restoreEntry").mockImplementation(
      (state, entry, kind) => restoreEntry(state, entry, kind, () => false));
  }),
  "an upload's undo that is kept leaves nothing to redo": mutant(() => {
    vi.spyOn(history, "restoreCleared").mockImplementation((state) => state);
  }),
  "an upload's undo leaves what could be redone": mutant(() => {
    vi.spyOn(history, "takeUndo").mockImplementation((state) => {
      const taken = takeUndo(state);
      return taken.entry && taken.entry.freshAssets.length > 0
        ? { ...taken, state: { ...taken.state, redo: state.redo } } : taken;
    });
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
