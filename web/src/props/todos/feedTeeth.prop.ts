// pattern: Imperative Shell
// The todo feed property's teeth: wrong versions of the feed, each of which
// the property must catch, by a report naming the invariant the mutant
// breaks. A mutant that survives means the property cannot see that bug.
import { feedEntries } from "../../todos/feed";
import { expectMutantsCaught } from "../gate";
import { captureFaultWarnings } from "../warningsCapture";
import { exampleArb, type Example } from "./arbitraries";
import { isTodoText } from "./model";
import { REAL, runExample, type Reducer } from "./run";

captureFaultWarnings("todos teeth");

const NUM_RUNS = 20_000;
const TIME_LIMIT_MS = 15_000;

interface Mutant {
  reduce: Reducer;
  catches: readonly string[];
}

const MUTANTS: Record<string, Mutant> = {
  "an answer lands with nothing replayed over it": {
    catches: ["local-text"],
    reduce: (state, event) =>
      event.type === "loaded" && event.load === state.load
        ? REAL({ ...state, pending: [] }, event) : REAL(state, event),
  },
  "a load covers undelivered batches": {
    catches: ["local-text"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type !== "load-started" ? next : {
        ...next,
        pending: next.pending.map((b) => ({ ...b, coveredBy: event.load })),
      };
    },
  },
  // The refused edit stays pending, so it covers the server's list for good.
  "a dropped batch is ignored": {
    catches: ["settled", "converge"],
    reduce: (state, event) =>
      event.type === "dropped" ? state : REAL(state, event),
  },
  "a superseded load's answer lands": {
    catches: ["stale"],
    reduce: (state, event) =>
      (event.type === "loaded" || event.type === "load-failed")
        && state.load !== null
        ? REAL(state, { ...event, load: state.load }) : REAL(state, event),
  },
  // Another device then makes the block a todo, and the list shows theirs.
  "a plain edit of an unlisted block is forgotten": {
    catches: ["local-text", "settled"],
    reduce: (state, event) => {
      const forgotten = event.type === "local" && state.load === null
        && event.ops.every((op) => op.op === "update_text"
          && !isTodoText(op.text)
          && !feedEntries(state)?.some((t) => t.uid === op.uid));
      return forgotten ? state : REAL(state, event);
    },
  },
  // A later delivery replays in the right order and so changes the list,
  // which "typing" sees when that delivery was plain text.
  "a remote batch replays over undelivered edits": {
    catches: ["local-text", "typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      if (event.type !== "remote" || next === state) return next;
      const over = REAL(state, { ...event, type: "local", id: "remote",
                                 title: null });
      return { ...next, entries: over.entries };
    },
  },
  "a delivery wants no load": {
    catches: ["settled"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type === "delivered"
        ? { ...next, wanted: state.wanted } : next;
    },
  },
  "a failed load is not wanted again": {
    catches: ["wanted", "settled"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type === "load-failed" && next !== state
        ? { ...next, wanted: state.wanted } : next;
    },
  },
  "every delivery wants a load": {
    catches: ["typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return event.type === "delivered" ? { ...next, wanted: true } : next;
    },
  },
  "every batch makes a new state": {
    catches: ["unrelated"],
    reduce: (state, event) =>
      event.type === "local" || event.type === "remote"
        ? { ...REAL(state, event) } : REAL(state, event),
  },
  "every event gives a new array": {
    catches: ["array", "typing"],
    reduce: (state, event) => {
      const next = REAL(state, event);
      return next === state || next.entries === null ? next
        : { ...next, entries: [...next.entries] };
    },
  },
};

expectMutantsCaught({
  suite: "todos property", mutants: MUTANTS, arbs: [exampleArb],
  problems: async (mutant, example: Example) =>
    runExample(example, mutant.reduce).problems,
  numRuns: NUM_RUNS, limitMs: TIME_LIMIT_MS,
});
