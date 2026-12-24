// pattern: Imperative Shell
// The Todos page's add line: edits, ×s, picks and Enters in any order lose
// no word, show the date that would be sent, keep words put back with the ×
// as text for as long as they stand, and clear the line only once its todo is
// queued (addDraftRun.ts). Pure: no server, no DOM.
import { test } from "vitest";
import { checkGateProperty, EXAMPLES } from "../gate";
import { bump, type Reach, type Tally } from "../reach";
import { captureFaultWarnings } from "../warningsCapture";
import { draftStepsArb, runDraft, type Step } from "./addDraftRun";

captureFaultWarnings("todos add line");

/** Many, for the rarest label below; they take a few seconds. */
const NUM_RUNS = 200_000;
const PROPERTY_LIMIT_MS = 30_000;

const REACH: Reach = {
  per: EXAMPLES,
  // Floors: half the lowest share over 30 unseeded runs, 2026-12-24.
  floors: {
    "added with a pick": 0.0062,
    "added with words kept": 0.0029,
    "back to the first of two kept": 0.000073,
    "by or on on the chip": 0.029,
    "kept words at the end": 0.042,
    "kept words changed": 0.016,
    "kept words moved": 0.002,
    "marker dated": 0.0061,
    "on left in the text": 0.046,
    "picked over date words": 0.033,
    "refused with a pick": 0.0058,
    "refused with words kept": 0.0027,
    "same words in a new line": 0.00016,
    "same words typed again": 0.0024,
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
