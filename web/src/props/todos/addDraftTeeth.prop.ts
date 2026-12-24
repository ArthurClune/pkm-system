// pattern: Imperative Shell
// The add line property's teeth: wrong versions of the draft, each of which
// the property must catch by the invariant it breaks.
import { EMPTY_DRAFT } from "../../todos/addDraft";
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
  "by goes with the date unseen": {
    catches: ["unseen"],
    readDraft: (draft, today) =>
      ({ ...REAL.readDraft(draft, today), chipWords: null }),
  },
  "on goes with today and tomorrow": {
    catches: ["on", "offered"],
    readDraft: (draft, today) => {
      const read = REAL.readDraft(draft, today);
      const near = /^(.*\S)\s+(on)$/i.exec(read.text);
      if (near === null || !/^to/i.test(read.words ?? "")) return read;
      const words = `${near[2]} ${read.words}`;
      return { ...read, text: near[1], words, chipWords: words };
    },
  },
  "a pick drops the date words": {
    catches: ["lost"],
    readDraft: (draft, today) => {
      const read = REAL.readDraft(draft, today);
      return draft.picked === undefined ? read
        : { ...read, text: typedDue(read.text, TODAY)?.text ?? read.text };
    },
  },
  // Enter on a blank line drops its picked day too.
  "Enter clears a refused line": {
    catches: ["line", "picked"],
    submitDraft: (...args) => {
      REAL.submitDraft(...args);
      return EMPTY_DRAFT;
    },
  },
  "a line that was added stays": {
    catches: ["line"],
    submitDraft: (draft, today, add) => {
      REAL.submitDraft(draft, today, add);
      return draft;
    },
  },
  "a refused line loses its day and kept words": {
    catches: ["picked", "kept", "offered"],
    submitDraft: (draft, today, add) => {
      const next = REAL.submitDraft(draft, today, add);
      return { ...EMPTY_DRAFT, line: next.line };
    },
  },
  "the picked day goes on to the next todo": {
    catches: ["default", "offered", "shown"],
    submitDraft: (draft, today, add) => ({
      ...REAL.submitDraft(draft, today, add), picked: draft.picked }),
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
