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
  "no row is held": {
    catches: ["frozen"],
    heldRows: ({ due }) => due,
  },
  // A late feed answer, or late rows, above a line being typed.
  "a strip that was not there is let in": {
    catches: ["frozen"],
    heldRows: (args) =>
      args.shown.length === 0 ? args.due : REAL.heldRows(args),
  },
  "the line that it failed is let in": {
    catches: ["frozen"],
    stillFailed: (_held, _shown, now) => now,
  },
  "the strip goes with its last todo": {
    catches: ["frozen"],
    heldRows: (args) => args.due.length === 0 ? [] : REAL.heldRows(args),
  },
  "a row goes once the feed has lost its block": {
    catches: ["frozen"],
    heldRows: (args) => REAL.heldRows(args).filter((e) =>
      args.entries.some((n) => n.uid === e.uid)),
  },
  "held rows are sorted anew": {
    catches: ["frozen"],
    heldRows: (args) => {
      const at = (row: TodoEntry) =>
        args.due.findIndex((e) => e.uid === row.uid);
      return [...REAL.heldRows(args)].sort((a, b) => at(a) - at(b));
    },
  },
  "a held row shows what it last showed": {
    catches: ["live"],
    heldRows: (args) => args.held ? args.shown : args.due,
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
  "a cancelled pointer ends the press, so a drag is none": {
    catches: ["early"],
    pressSign: (e) => e.type === "pointercancel" ? "end" : REAL.pressSign(e),
  },
  "a drag by touch is no press": {
    catches: ["early"],
    pressSign: (e) => e.type === "dragstart" ? null : REAL.pressSign(e),
  },
  "a drag's end is not heard as one": {
    catches: ["stuck"],
    pressSign: (e) => e.type === "dragend" || e.type === "drop"
      ? null : REAL.pressSign(e),
  },
  "a modifier key ends the press": {
    catches: ["early"],
    pressSign: (e) => e.type === "keydown" ? "end" : REAL.pressSign(e),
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
