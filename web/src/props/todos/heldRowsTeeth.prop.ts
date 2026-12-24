// pattern: Imperative Shell
// The due strip's rows property's teeth: wrong versions of the strip's rules,
// each of which the property must catch by the invariant it breaks.
import type { TodoEntry } from "../../todos/sections";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, REAL, runHeld, type Example,
         type Machine } from "./heldRowsRun";

captureFaultWarnings("todos due strip teeth");

interface Mutant extends Partial<Machine> { catches: readonly string[] }

const MUTANTS: Record<string, Mutant> = {
  "nothing is held": {
    catches: ["frozen"],
    stripView: ({ now }) => now,
  },
  // A late feed answer, or late rows, above a line being typed.
  "a strip that was not there is let in": {
    catches: ["frozen"],
    stripView: (args) => args.shown.rows.length === 0 && !args.shown.failed
      ? { ...REAL.stripView(args), rows: args.now.rows } : REAL.stripView(args),
  },
  "the line that it failed is let in": {
    catches: ["frozen"],
    stripView: (args) =>
      ({ ...REAL.stripView(args), failed: args.now.failed }),
  },
  "the strip goes with its last todo": {
    catches: ["frozen"],
    stripView: (args) => args.now.rows.length === 0
      ? { ...REAL.stripView(args), rows: [] } : REAL.stripView(args),
  },
  "a row goes once the feed has lost its block": {
    catches: ["frozen"],
    stripView: (args) => {
      const view = REAL.stripView(args);
      return { ...view, rows: view.rows.filter((e) =>
        args.entries.some((n) => n.uid === e.uid)) };
    },
  },
  "held rows are sorted anew": {
    catches: ["frozen"],
    stripView: (args) => {
      const view = REAL.stripView(args);
      const at = (row: TodoEntry) =>
        args.now.rows.findIndex((e) => e.uid === row.uid);
      return { ...view, rows: [...view.rows].sort(
        (a, b) => at(a) - at(b)) };
    },
  },
  "a held row shows what it last showed": {
    catches: ["live"],
    stripView: (args) => args.held ? args.shown : args.now,
  },
  "an open editor does not hold": {
    catches: ["early"],
    stepHold: (hold, event) =>
      ({ ...REAL.stepHold(hold, event), editing: false }),
  },
  "an editor that was left still holds": {
    catches: ["stuck"],
    stepHold: (hold, event) => {
      const next = REAL.stepHold(hold, event);
      return { ...next, editing: hold.editing || next.editing };
    },
  },
  "a press does not hold": {
    catches: ["early"],
    stepHold: (hold, event) =>
      event.t === "down" ? hold : REAL.stepHold(hold, event),
  },
  "a press never ends": {
    catches: ["stuck"],
    stepHold: (hold, event) =>
      event.t === "end" ? hold : REAL.stepHold(hold, event),
  },
  "a press is over before its click": {
    catches: ["early"],
    stepHold: (hold, event) => event.t === "end"
      ? { ...hold, press: "none" } : REAL.stepHold(hold, event),
  },
  "a press is over when the editor closes": {
    catches: ["early"],
    stepHold: (hold, event) => event.t === "settle"
      ? { editing: event.editing, press: "none" } : REAL.stepHold(hold, event),
  },
  "a press does not start anew while the last one ends": {
    catches: ["early"],
    stepHold: (hold, event) => event.t === "down" && hold.press === "over"
      ? hold : REAL.stepHold(hold, event),
  },
};

expectMutantsCaught({
  suite: "todos due strip property", mutants: MUTANTS, arbs: [exampleArb],
  problems: async (mutant, example: Example) =>
    runHeld(example, { ...REAL, ...mutant }).problems,
  numRuns: 60_000, limitMs: 15_000,
});
