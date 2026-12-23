// pattern: Imperative Shell
// The Todos page's add line: edits, ×s and picks in any order lose no word,
// show the date that would be sent, and keep words put back with the × as
// text for as long as they stand (addDraftRun.ts). Pure: no server, no DOM.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { draftStepsArb, runDraft, type Step } from "./addDraftRun";

captureFaultWarnings("todos add line");

/** Sized for about two seconds. */
const NUM_RUNS = 100_000;
const PROPERTY_LIMIT_MS = 30_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded runs, 2026-12-23.
  floors: {
    "back to the first of two kept": 0.00005,
    "kept words at the end": 0.047,
    "kept words changed": 0.02,
    "kept words moved": 0.0025,
    "marker dated": 0.0082,
    "picked over date words": 0.039,
    "same words in a new line": 0.00024,
    "same words typed again": 0.0037,
  },
};

test("todos add line property", async () => {
  const tally: Tally = new Map();
  await checkGateProperty({
    suite: "todos add line property", file: "todos/addDraft.prop.ts",
    arbs: [draftStepsArb],
    predicate: async (steps: Step[]) => {
      const { problems, reached } = runDraft(steps);
      for (const label of reached) bump(tally, label);
      if (problems.length > 0) throw new Error(problems.join("\n"));
    },
    numRuns: NUM_RUNS, limitMs: PROPERTY_LIMIT_MS, tally, reach: REACH,
    show: ([steps]) => `counterexample: steps\n${
      steps.map((s, i) => `  ${i} ${JSON.stringify(s)}`).join("\n")}`,
  });
});
