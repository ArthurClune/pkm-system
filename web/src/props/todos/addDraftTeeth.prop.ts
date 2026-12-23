// pattern: Imperative Shell
// The add line property's teeth: wrong versions of the draft, each of which
// the property must catch by the invariant it breaks.
import { typedDue } from "../../todos/typedDue";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { draftStepsArb, REAL, runDraft, TODAY, type Machine,
         type Step } from "./addDraftRun";

captureFaultWarnings("todos add line teeth");

interface Mutant extends Partial<Machine> { catches: readonly string[] }

const MUTANTS: Record<string, Mutant> = {
  "kept words stay where they were": {
    catches: ["offered", "kept"],
    typeLine: (draft, line) => ({ ...draft, line }),
  },
  "any key brings kept words back": {
    catches: ["kept"],
    typeLine: (draft, line) => ({ ...draft, line, kept: [] }),
  },
  // Text pasted over a line that ends in the same word is then not a date.
  "the caret is not looked at": {
    catches: ["offered", "kept"],
    typeLine: (draft, line) => REAL.typeLine(draft, line, 0),
  },
  "a second × forgets the first": {
    catches: ["kept"],
    keepWords: (draft, today) => {
      const next = REAL.keepWords(draft, today);
      return { ...next, kept: next.kept.slice(-1) };
    },
  },
  "date words win over a pick": {
    catches: ["picked", "shown"],
    readDraft: (draft, today) => typedDue(draft.line, today) === null
      ? REAL.readDraft(draft, today)
      : REAL.readDraft({ ...draft, picked: undefined }, today),
  },
  "a pick drops the date words": {
    catches: ["lost"],
    readDraft: (draft, today) => {
      const read = REAL.readDraft(draft, today);
      return draft.picked === undefined ? read
        : { ...read, text: typedDue(read.text, TODAY)?.text ?? read.text };
    },
  },
  "nothing typed is sent as no date": {
    catches: ["default", "shown"],
    readDraft: (draft, today) => {
      const read = REAL.readDraft(draft, today);
      return { ...read, due: read.due ?? null };
    },
  },
};

expectMutantsCaught({
  suite: "todos add line property", mutants: MUTANTS, arbs: [draftStepsArb],
  problems: async (mutant, steps: Step[]) =>
    runDraft(steps, { ...REAL, ...mutant }).problems,
  numRuns: 100_000, limitMs: 15_000,
});
